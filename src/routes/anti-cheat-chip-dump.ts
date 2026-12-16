/**
 * GET/POST /cron/anti-cheat-chip-dump
 *
 * Phase X7.4 — closes the chip-dump portion of P0-E1.
 *
 * Cadence: every 30 minutes.
 *
 * Detector goal: surface (giver, receiver) pairs where one user has
 * consistently shipped chips to the other through head-to-head play. The
 * pair pattern is the strongest signal: a single one-off loss is just a bad
 * session, but if the same A-loses-to-B pattern recurs across many hands
 * within 24h with a high loss ratio, it's likely chip dumping.
 *
 * Signal: aggregate hand_history.players by (giver_id, receiver_id) pairs
 * over last 24h. Compute:
 *   - hands_played_together
 *   - giver's net loss to this specific receiver
 *   - giver's net result with everyone else
 * Threshold:
 *   - high     = pair has 30+ hands together AND giver lost > 80% of those AND
 *                net transfer > 5000 chips
 *   - critical = same as high BUT giver's win rate vs everyone else >= 50%
 *                (the loss is targeted, not just a bad player)
 *
 * Per Tier-E v1 contract: FLAG-ONLY. Both ids in the pair get a flag row
 * (giver and receiver — admin reviews the pair-level evidence in `reason`).
 *
 * Note: this is intentionally narrower than the existing collusion-scan.ts
 * (which checks 4 patterns including soft-play and timing-correlation).
 * Chip-dump-specific gives admins one focused queue rather than blending
 * dump signal into the existing collusion view.
 *
 * Auth: /cron/* middleware chain.
 */
import type { Context } from 'hono';
import { getSupabase } from '../lib/supabase.js';
import { resolveScanWindow, ScanWindowError, dedupeSinceFor } from '../lib/scanWindow.js';
import { pagedSelectKeyset } from '../lib/pagedSelectKeyset.js';
import { DeadlineExceededError, withDeadline } from '../lib/withDeadline.js';
import { ChipDumpAccumulator, type ChipDumpHand } from '../lib/integrityScanAccumulators.js';

const WINDOW_HOURS = 24;
const FLAG_DEDUPE_HOURS = 24;
const MIN_HANDS_TOGETHER = 30;
const MIN_LOSS_RATIO = 0.8;
const MIN_NET_CHIPS = 5000;
const MAX_SCAN_HANDS = 50_000;
/**
 * 500-row pages halve per-query JSONB detoasting and incremental-sort pressure
 * on `hand_history` so every page finishes well under PostgREST's 8s statement
 * timeout (Dec 16 22:30Z timeout at 1,000 rows/page).
 */
export const SCAN_PAGE_SIZE = 500;
export const DEADLINE_MS = 90_000;
export const READ_BUDGET_MS = 60_000;
const PAGE_DEADLINE_MS = 15_000;
export const FLAG_BATCH_SIZE = 100;

interface ScanResult {
  pairs_scanned: number;
  flags_written: number;
  flags_skipped_existing: number;
  errors: string[];
}

interface ChipDumpFlagCandidate {
  playerId: string;
  counterparty: string;
  row: {
    player_id: string;
    flag_type: 'chip_dump';
    severity: 'high' | 'critical';
    reason: string;
    status: 'open';
  };
}

export async function antiCheatChipDump(c: Context) {
  const supabase = getSupabase();
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const deadlineAt = startedMs + DEADLINE_MS;

  let scanWindow;
  try {
    scanWindow = await resolveScanWindow(c, WINDOW_HOURS);
  } catch (err) {
    if (err instanceof ScanWindowError) return c.json({ ok: false, error: err.message }, 400);
    throw err;
  }
  const since = scanWindow.start.toISOString();
  const until = scanWindow.end.toISOString();
  const dedupeSince = dedupeSinceFor(scanWindow, FLAG_DEDUPE_HOURS).toISOString();

  const result: ScanResult = {
    pairs_scanned: 0,
    flags_written: 0,
    flags_skipped_existing: 0,
    errors: [],
  };

  const accumulator = new ChipDumpAccumulator();
  const { pairs, userTotals } = accumulator;
  let handsScanned = 0;
  let handsTruncated = false;
  let hitBudget = false;
  let deadlineHit = false;
  let keysetPagesCount = 0;
  let cursorEnd: string | null = null;
  try {
    // Descending keyset cursor on (created_at, id) uses idx_hand_history_created
    // in O(page) instead of O(offset) scans that caused 69-223s timeouts (Dec 15-16).
    // Plain .lte('created_at', beforeCreatedAt) stays as an Index Cond alongside
    // the strict .or() tiebreaker so deep pages never degrade to full-window filters.
    const remainingForRead = Math.max(0, deadlineAt - Date.now());
    const paged = await pagedSelectKeyset<ChipDumpHand>(
      (beforeCreatedAt, beforeId) => {
        let q = supabase
          .from('hand_history')
          .select('id, players, winners, pot_size, created_at')
          .gte('created_at', since)
          .not('ended_at', 'is', null);
        if (beforeCreatedAt !== null && beforeId !== null) {
          q = q
            .lte('created_at', beforeCreatedAt)
            .or(
              `created_at.lt.${beforeCreatedAt},and(created_at.eq.${beforeCreatedAt},id.lt.${beforeId})`,
            );
        } else {
          q = q.lt('created_at', until);
        }
        return q
          .order('created_at', { ascending: false })
          .order('id', { ascending: false });
      },
      {
        maxRows: MAX_SCAN_HANDS,
        pageSize: SCAN_PAGE_SIZE,
        budgetMs: Math.min(READ_BUDGET_MS, remainingForRead),
        pageDeadlineMs: PAGE_DEADLINE_MS,
        onPage: (page) => { for (const hand of page) accumulator.addHand(hand); },
      },
    );
    handsScanned = paged.count;
    handsTruncated = paged.hitRowCap || paged.hitBudget;
    hitBudget = paged.hitBudget;
    keysetPagesCount = paged.pages;
    cursorEnd = paged.cursorEnd;
    if (Date.now() >= deadlineAt) deadlineHit = true;
  } catch (readErr) {
    result.errors.push(
      `hand_history scan: ${readErr instanceof Error ? readErr.message : 'read failed'}`,
    );
    return c.json({ ok: false, started_at: startedAt, ...result }, 500);
  }

  // Reads completed before the first flag write. No raw hand JSON remains.
  result.pairs_scanned = pairs.size;

  // Evaluate each pair against thresholds and build candidate flag rows.
  const candidates: ChipDumpFlagCandidate[] = [];
  for (const acc of pairs.values()) {
    if (acc.hands_together < MIN_HANDS_TOGETHER) continue;
    const lossRatio = acc.giver_losses_to_receiver / acc.hands_together;
    if (lossRatio < MIN_LOSS_RATIO) continue;
    if (acc.net_transfer < MIN_NET_CHIPS) continue;

    // Round 69 fix: compute giver's win rate EXCLUDING the contaminated pair.
    // Otherwise a savvy cheater whose only losing record is to the receiver
    // looks like a "bad player" overall and never crosses the critical tier
    // (giverWinRateOverall >= 0.5).
    const giverTotals = userTotals.get(acc.giver);
    // The former second pair map incremented once beside hands_together and
    // always recorded zero wins: this pair exists only when the giver loses.
    // Reuse those identical counters instead of retaining a duplicate map.
    const vsPair = { hands: acc.hands_together, wins: 0 };
    const handsExcludingPair = (giverTotals?.hands ?? 0) - vsPair.hands;
    const winsExcludingPair = (giverTotals?.wins ?? 0) - vsPair.wins;
    const giverWinRateExcludingPair =
      handsExcludingPair > 0 ? winsExcludingPair / handsExcludingPair : 0;
    const severity = giverWinRateExcludingPair >= 0.5 ? 'critical' : 'high';

    for (const playerId of [acc.giver, acc.receiver]) {
      const counterparty = playerId === acc.giver ? acc.receiver : acc.giver;
      const role = playerId === acc.giver ? 'giver' : 'receiver';
      candidates.push({
        playerId,
        counterparty,
        row: {
          player_id: playerId,
          flag_type: 'chip_dump',
          severity,
          reason: JSON.stringify({
            detector: 'chip_dump_pair_v2',
            role,
            counterparty_user_id: counterparty,
            hands_together: acc.hands_together,
            giver_loss_ratio: Number(lossRatio.toFixed(3)),
            net_chips_transferred: Math.round(acc.net_transfer),
            giver_win_rate_excluding_pair: Number(giverWinRateExcludingPair.toFixed(3)),
            window_hours: WINDOW_HOURS,
          }),
          status: 'open',
        },
      });
    }
  }

  // Batched dedupe SELECT + bulk INSERT (replaces N+1 per-player serial queries).
  if (candidates.length > 0 && !deadlineHit) {
    const uniquePlayerIds = [...new Set(candidates.map((cand) => cand.playerId))];
    // Round 69 fix preserved: dedupe by (player_id, flag_type, counterparty_user_id)
    // so a multi-target dumper gets a separate flag per receiver.
    const existingPairs = new Set<string>();
    const dedupedPlayers = new Set<string>();

    for (let i = 0; i < uniquePlayerIds.length; i += FLAG_BATCH_SIZE) {
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        deadlineHit = true;
        break;
      }
      const chunk = uniquePlayerIds.slice(i, i + FLAG_BATCH_SIZE);
      try {
        const { data: existing, error: dedupeErr } = await withDeadline(
          supabase
            .from('anti_cheat_flags')
            .select('id, player_id, reason')
            .in('player_id', chunk)
            .eq('flag_type', 'chip_dump')
            .eq('status', 'open')
            .gte('flagged_at', dedupeSince),
          remainingMs,
          `anti_cheat_flags chip_dump dedupe (${chunk.length} players)`,
        );
        if (dedupeErr) {
          result.errors.push(`dedupe batch: ${dedupeErr.message}`);
          continue;
        }
        for (const pid of chunk) dedupedPlayers.add(pid);
        for (const row of (existing ?? []) as Array<{ player_id?: string | null; reason?: unknown }>) {
          if (!row.player_id) continue;
          try {
            const parsed = JSON.parse(String(row.reason ?? '{}')) as { counterparty_user_id?: unknown };
            if (typeof parsed.counterparty_user_id === 'string') {
              existingPairs.add(`${row.player_id}::${parsed.counterparty_user_id}`);
            }
          } catch {
            // Ignore malformed legacy reason JSON during dedupe lookup.
          }
        }
      } catch (err) {
        if (err instanceof DeadlineExceededError) {
          deadlineHit = true;
          break;
        }
        result.errors.push(`dedupe batch: ${(err as Error).message}`);
      }
    }

    const toInsert: ChipDumpFlagCandidate['row'][] = [];
    for (const cand of candidates) {
      if (!dedupedPlayers.has(cand.playerId)) continue;
      const key = `${cand.playerId}::${cand.counterparty}`;
      if (existingPairs.has(key)) {
        result.flags_skipped_existing += 1;
        continue;
      }
      existingPairs.add(key);
      toInsert.push(cand.row);
    }

    if (scanWindow.dryRun) {
      result.flags_written += toInsert.length;
    } else if (toInsert.length > 0 && !deadlineHit) {
      for (let i = 0; i < toInsert.length; i += FLAG_BATCH_SIZE) {
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) {
          deadlineHit = true;
          break;
        }
        const batch = toInsert.slice(i, i + FLAG_BATCH_SIZE);
        try {
          const { error: insErr } = await withDeadline(
            supabase.from('anti_cheat_flags').insert(batch),
            remainingMs,
            `anti_cheat_flags chip_dump insert (${batch.length} rows)`,
          );
          if (insErr) {
            result.errors.push(`bulk insert (${batch.length} rows): ${insErr.message}`);
            continue;
          }
          result.flags_written += batch.length;
        } catch (err) {
          if (err instanceof DeadlineExceededError) {
            deadlineHit = true;
            break;
          }
          result.errors.push(`bulk insert (${batch.length} rows): ${(err as Error).message}`);
        }
      }
    }
  }

  return c.json({
    ok: result.errors.length === 0,
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    window_hours: WINDOW_HOURS,
    window: { start: since, end: until },
    window_overridden: scanWindow.overridden,
    hands_scanned: handsScanned,
    hands_truncated: handsTruncated,
    hit_budget: hitBudget,
    deadline_hit: deadlineHit,
    page_size: SCAN_PAGE_SIZE,
    pages: keysetPagesCount,
    cursor_end: cursorEnd,
    duration_ms: Date.now() - startedMs,
    dry_run: scanWindow.dryRun,
    ...result,
  });
}
