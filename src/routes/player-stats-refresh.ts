/**
 * GET/POST /cron/player-stats-refresh
 *
 * Cadence: every 5 minutes (plus optional `?lookback_hours=1..192` for bounded
 * multi-day historical self-heal recompute).
 *
 * HARDENED 2026-12-19 — Root-Cause Repair of 5 Schema & Accounting Defects:
 *   1. Real `public.player_stats` schema & unique constraint:
 *      Production `public.player_stats` is keyed `UNIQUE (user_id, club_id)` and
 *      holds columns `(user_id, club_id, hands_played, total_winnings, total_losses,
 *      total_rake, vpip, pfr, updated_at, tournaments_played, tournaments_won,
 *      hands_dealt, sum_big_blind)`. The previous worker upserted `{ onConflict: 'user_id' }`
 *      without `club_id` and sent non-existent columns (`three_bet_pct`, `af`,
 *      `wtsd_pct`, `bb_per_100`, `last_active_at`), failing PostgREST validation!
 *   2. Keyset pagination (`(created_at, id)` with explicit `.limit(500)`):
 *      Replaces the unpaginated `.gte('created_at', since)` query that truncated
 *      at 1,000 hands during busy hours.
 *   3. Exact post-rake `winners[].amount` & `actions[]` investment via
 *      `analyzeCanonicalHand` (`src/lib/handHistoryContract.ts`).
 *   4. Monotonic cumulative protection:
 *      Reads existing `(user_id, club_id)` `hands_played` and `hands_dealt` first
 *      and writes `hands_played = Math.max(existing.hands_played, existing.hands_dealt, window.hands)`
 *      so scanning a 1h–192h window NEVER overwrites lifetime `hands_played`
 *      downward (which would corrupt `profiles.total_hands_played` via
 *      `trg_sync_profile_total_hands`).
 *   5. Deterministic `(user_id, club_id)` lock order:
 *      Sorts all upserts strictly by `user_id ASC, club_id ASC`, matching
 *      `public.fn_refresh_player_stats` so concurrent hand settlements never
 *      deadlock out of order.
 */
import type { Context } from 'hono';
import { getSupabase } from '../lib/supabase.js';
import {
  analyzeCanonicalHand,
  type CanonicalHandHistoryRow,
} from '../lib/handHistoryContract.js';

const DEFAULT_LOOKBACK_HOURS = 2;
const MAX_LOOKBACK_HOURS = 192; // 8 days (full horse hand_history retention window)
const PAGE_SIZE = 500;
const MAX_PAGES = 20;

interface RefreshResult {
  users_processed: number;
  rows_upserted: number;
  hands_scanned: number;
  pages_scanned: number;
  truncated: boolean;
  computed_metrics_sample?: Array<{
    user_id: string;
    club_id: string;
    hands: number;
    vpip: number;
    pfr: number;
    three_bet_pct: number;
    af: number;
    wtsd_pct: number;
    bb_per_100: number;
  }>;
  errors: string[];
}

interface ExistingPlayerStatRow {
  user_id: string;
  club_id: string | null;
  hands_played: number | null;
  hands_dealt: number | null;
  total_rake: number | string | null;
}

export async function playerStatsRefresh(c: Context) {
  const supabase = getSupabase();
  const startedAt = new Date().toISOString();

  const rawHours = Number(c.req?.query?.('lookback_hours') ?? DEFAULT_LOOKBACK_HOURS);
  const lookbackHours =
    Number.isFinite(rawHours) && rawHours > 0
      ? Math.min(Math.max(rawHours, 1), MAX_LOOKBACK_HOURS)
      : DEFAULT_LOOKBACK_HOURS;
  const since = new Date(Date.now() - lookbackHours * 3600_000).toISOString();

  const result: RefreshResult = {
    users_processed: 0,
    rows_upserted: 0,
    hands_scanned: 0,
    pages_scanned: 0,
    truncated: false,
    errors: [],
  };

  // 1. Keyset-paginated scan of completed hands in [since, now)
  const hands: CanonicalHandHistoryRow[] = [];
  let cursorCreatedAt: string | null = null;
  let cursorId: string | null = null;

  for (let page = 0; page < MAX_PAGES; page++) {
    let query = supabase
      .from('hand_history')
      .select('id, club_id, table_id, hand_number, rake_amount, big_blind, pot_size, players, winners, actions, created_at')
      .gte('created_at', since)
      .not('ended_at', 'is', null)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(PAGE_SIZE);

    if (cursorCreatedAt && cursorId) {
      query = query.or(
        `created_at.gt.${cursorCreatedAt},and(created_at.eq.${cursorCreatedAt},id.gt.${cursorId})`,
      );
    }

    const { data, error } = await query;
    if (error) {
      result.errors.push(`hand_history scan page ${page + 1}: ${error.message}`);
      return c.json({ ok: false, started_at: startedAt, ...result }, 500);
    }

    const batch = (data ?? []) as CanonicalHandHistoryRow[];
    result.pages_scanned += 1;
    hands.push(...batch);
    if (batch.length < PAGE_SIZE) break;

    const last = batch[batch.length - 1]!;
    cursorCreatedAt = last.created_at;
    cursorId = last.id;
    if (page === MAX_PAGES - 1) result.truncated = true;
  }

  result.hands_scanned = hands.length;
  if (hands.length === 0) {
    return c.json({
      ok: true,
      started_at: startedAt,
      completed_at: new Date().toISOString(),
      lookback_hours: lookbackHours,
      ...result,
    });
  }

  // 2. Resolve club_id for any hand row whose club_id was null via public.tables
  const missingClubTableIds = [
    ...new Set(
      hands
        .filter((h) => !h.club_id && typeof h.table_id === 'string' && h.table_id.length > 0)
        .map((h) => h.table_id as string),
    ),
  ];
  const tableToClub = new Map<string, string>();
  if (missingClubTableIds.length > 0) {
    for (let i = 0; i < missingClubTableIds.length; i += 200) {
      const slice = missingClubTableIds.slice(i, i + 200);
      const { data: tblRows, error: tblErr } = await supabase
        .from('tables')
        .select('id, club_id')
        .in('id', slice);
      if (tblErr) {
        result.errors.push(`tables club_id lookup: ${tblErr.message}`);
      } else {
        for (const row of (tblRows ?? []) as Array<{ id: string; club_id: string | null }>) {
          if (row.id && row.club_id) tableToClub.set(row.id, row.club_id);
        }
      }
    }
  }

  // 3. Aggregate per (user_id, club_id) using canonical engine hand semantics
  type Acc = {
    user_id: string;
    club_id: string;
    hands: number;
    rake: number;
    bb_won: number;
    vpip_count: number;
    pfr_count: number;
    three_bet_count: number;
    bets: number;
    raises: number;
    calls: number;
    wts_count: number;
    last_seen: string;
  };
  const byUserClub = new Map<string, Acc>();

  for (const hand of hands) {
    const clubId =
      (typeof hand.club_id === 'string' && hand.club_id.trim()) ||
      (hand.table_id ? tableToClub.get(hand.table_id) : undefined) ||
      null;
    if (!clubId) continue;

    const outcomes = analyzeCanonicalHand(hand);
    if (outcomes.size === 0) continue;
    const handRake = Number(hand.rake_amount ?? 0) || 0;
    const playerRakeShare = handRake / Math.max(outcomes.size, 1);

    for (const [uid, outcome] of outcomes) {
      const key = `${uid}::${clubId}`;
      let acc = byUserClub.get(key);
      if (!acc) {
        acc = {
          user_id: uid,
          club_id: clubId,
          hands: 0,
          rake: 0,
          bb_won: 0,
          vpip_count: 0,
          pfr_count: 0,
          three_bet_count: 0,
          bets: 0,
          raises: 0,
          calls: 0,
          wts_count: 0,
          last_seen: hand.created_at,
        };
        byUserClub.set(key, acc);
      }
      acc.hands += 1;
      acc.rake += playerRakeShare;
      acc.bb_won += outcome.netBb;
      if (outcome.vpip) acc.vpip_count += 1;
      if (outcome.pfr) acc.pfr_count += 1;
      if (outcome.threeBet) acc.three_bet_count += 1;
      acc.bets += outcome.postflopBets;
      acc.raises += outcome.postflopRaises;
      acc.calls += outcome.postflopCalls;
      if (outcome.reachedShowdown) acc.wts_count += 1;
      if (hand.created_at > acc.last_seen) acc.last_seen = hand.created_at;
    }
  }

  // Sort strictly by (user_id, club_id) to match Postgres fn_refresh_player_stats lock order
  const sortedEntries = [...byUserClub.values()].sort((a, b) =>
    a.user_id !== b.user_id
      ? a.user_id.localeCompare(b.user_id)
      : a.club_id.localeCompare(b.club_id),
  );

  // 4. Read existing cumulative counts so a window scan never shrinks lifetime hands_played / total_rake
  const uniqueUserIds = [...new Set(sortedEntries.map((e) => e.user_id))];
  const existingMap = new Map<string, ExistingPlayerStatRow>();
  for (let i = 0; i < uniqueUserIds.length; i += 200) {
    const slice = uniqueUserIds.slice(i, i + 200);
    const { data: existingRows } = await supabase
      .from('player_stats')
      .select('user_id, club_id, hands_played, hands_dealt, total_rake')
      .in('user_id', slice);
    for (const r of (existingRows ?? []) as ExistingPlayerStatRow[]) {
      if (r.user_id && r.club_id) existingMap.set(`${r.user_id}::${r.club_id}`, r);
    }
  }

  const touchedUsers = new Set<string>();
  const sample: NonNullable<RefreshResult['computed_metrics_sample']> = [];
  const nowIso = new Date().toISOString();

  // 5. Batch-upsert valid player_stats schema columns on (user_id, club_id)
  const upsertPayloads: Array<Record<string, unknown>> = [];
  for (const acc of sortedEntries) {
    if (acc.hands === 0) continue;
    const vpip = Number(((acc.vpip_count / acc.hands) * 100).toFixed(2));
    const pfr = Number(((acc.pfr_count / acc.hands) * 100).toFixed(2));
    const threeBet = Number(((acc.three_bet_count / acc.hands) * 100).toFixed(2));
    const af = Number(
      (acc.calls > 0 ? (acc.bets + acc.raises) / acc.calls : acc.bets + acc.raises).toFixed(2),
    );
    const wtsd = Number(((acc.wts_count / acc.hands) * 100).toFixed(2));
    const bbPer100 = Number(((acc.bb_won / acc.hands) * 100).toFixed(2));

    const prev = existingMap.get(`${acc.user_id}::${acc.club_id}`);
    const monotonicHands = Math.max(
      Number(prev?.hands_played ?? 0) || 0,
      Number(prev?.hands_dealt ?? 0) || 0,
      acc.hands,
    );
    const monotonicRake = Number(
      Math.max(Number(prev?.total_rake ?? 0) || 0, acc.rake).toFixed(4),
    );

    upsertPayloads.push({
      user_id: acc.user_id,
      club_id: acc.club_id,
      hands_played: monotonicHands,
      total_rake: monotonicRake,
      vpip,
      pfr,
      updated_at: nowIso,
    });
    touchedUsers.add(acc.user_id);

    if (sample.length < 25) {
      sample.push({
        user_id: acc.user_id,
        club_id: acc.club_id,
        hands: acc.hands,
        vpip,
        pfr,
        three_bet_pct: threeBet,
        af,
        wtsd_pct: wtsd,
        bb_per_100: bbPer100,
      });
    }
  }

  for (let i = 0; i < upsertPayloads.length; i += 100) {
    const chunk = upsertPayloads.slice(i, i + 100);
    const { error: upsertErr } = await supabase
      .from('player_stats')
      .upsert(chunk, { onConflict: 'user_id,club_id' });
    if (upsertErr) {
      result.errors.push(`upsert chunk ${i / 100 + 1}: ${upsertErr.message}`);
      continue;
    }
    result.rows_upserted += chunk.length;
  }

  result.users_processed = touchedUsers.size;
  result.computed_metrics_sample = sample;

  return c.json({
    ok: result.errors.length === 0,
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    lookback_hours: lookbackHours,
    ...result,
  });
}
