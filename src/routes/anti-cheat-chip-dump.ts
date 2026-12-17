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
 * Execution path (Wave 2 DB + Workers hardening, 2026-12-16):
 *   Aggregates up to MAX_SCAN_HANDS (50,000) recent completed hands inside
 *   Postgres via `public.detect_chip_dump_v1(p_since, p_until, p_max_hands)`
 *   (1.26s / 0 temp spill in production EXPLAIN, replacing 100 serial
 *   PostgREST JSONB pages that exceeded 60s HTTP timeouts).
 *
 * Threshold:
 *   - high     = pair has 30+ hands together AND giver lost > 80% of those AND
 *                net transfer > 5000 chips
 *   - critical = same as high BUT giver's win rate vs everyone else >= 50%
 *                (the loss is targeted, not just a bad player)
 *
 * Per Tier-E v1 contract: FLAG-ONLY. Both ids in the pair get a flag row
 * (giver and receiver — admin reviews the pair-level evidence in `reason`).
 *
 * Auth: /cron/* middleware chain.
 */
import type { Context } from 'hono';
import { getSupabase, getSupabaseWithTimeout } from '../lib/supabase.js';
import { resolveScanWindow, ScanWindowError, dedupeSinceFor } from '../lib/scanWindow.js';
import { DeadlineExceededError, withDeadline } from '../lib/withDeadline.js';

const WINDOW_HOURS = 24;
const FLAG_DEDUPE_HOURS = 24;
const MIN_HANDS_TOGETHER = 30;
const MIN_LOSS_RATIO = 0.8;
const MIN_NET_CHIPS = 5000;
export const MAX_SCAN_HANDS = 50_000;
export const DEADLINE_MS = 90_000;
/** Slightly above Postgres detect_chip_dump_v1 statement_timeout='30s'. */
export const RPC_DEADLINE_MS = 35_000;
export const FLAG_BATCH_SIZE = 100;

interface ChipDumpRpcRow {
  giver?: string | null;
  receiver?: string | null;
  giver_id?: string | null;
  receiver_id?: string | null;
  hands_together?: number | string | null;
  giver_losses_to_receiver?: number | string | null;
  giver_wins_vs_receiver?: number | string | null;
  net_transfer?: number | string | null;
  giver_total_hands?: number | string | null;
  giver_total_wins?: number | string | null;
  hands_scanned?: number | string | null;
  hands_truncated?: boolean | null;
}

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

  let rpcRows: ChipDumpRpcRow[] = [];
  let deadlineHit = false;
  try {
    const remainingForRpc = Math.max(0, deadlineAt - Date.now());
    const rpcClient = getSupabaseWithTimeout(RPC_DEADLINE_MS);
    const { data, error: rpcErr } = await withDeadline(
      rpcClient.rpc('detect_chip_dump_v1', {
        p_since: since,
        p_until: until,
        p_max_hands: MAX_SCAN_HANDS,
      } as Record<string, unknown>),
      Math.min(RPC_DEADLINE_MS, remainingForRpc),
      'detect_chip_dump_v1 RPC',
    );
    if (rpcErr) {
      result.errors.push(`detect_chip_dump_v1: ${rpcErr.message}`);
      return c.json({ ok: false, started_at: startedAt, ...result }, 500);
    }
    rpcRows = (data ?? []) as ChipDumpRpcRow[];
    if (Date.now() >= deadlineAt) deadlineHit = true;
  } catch (err) {
    result.errors.push(
      `detect_chip_dump_v1: ${err instanceof Error ? err.message : 'rpc failed'}`,
    );
    return c.json({ ok: false, started_at: startedAt, ...result }, 500);
  }

  const firstRow = rpcRows[0];
  const handsScanned = Number(firstRow?.hands_scanned ?? 0);
  const handsTruncated =
    typeof firstRow?.hands_truncated === 'boolean'
      ? firstRow.hands_truncated
      : handsScanned >= MAX_SCAN_HANDS;

  // Evaluate each aggregated pair against thresholds and build candidate flag rows.
  // Skip zero-finding metadata sentinel rows (where giver/receiver are null).
  const candidates: ChipDumpFlagCandidate[] = [];
  for (const row of rpcRows) {
    const rawGiver = row.giver ?? row.giver_id;
    const rawReceiver = row.receiver ?? row.receiver_id;
    const giver = typeof rawGiver === 'string' ? rawGiver.trim() : '';
    const receiver = typeof rawReceiver === 'string' ? rawReceiver.trim() : '';
    if (!giver || !receiver || giver === receiver) continue;
    result.pairs_scanned += 1;

    const handsTogether = Number(row.hands_together ?? 0);
    const giverLosses = Number(row.giver_losses_to_receiver ?? 0);
    const netTransfer = Number(row.net_transfer ?? 0);
    const giverTotalHands = Number(row.giver_total_hands ?? 0);
    const giverTotalWins = Number(row.giver_total_wins ?? 0);

    if (handsTogether < MIN_HANDS_TOGETHER) continue;
    const lossRatio = giverLosses / handsTogether;
    if (lossRatio < MIN_LOSS_RATIO) continue;
    if (netTransfer < MIN_NET_CHIPS) continue;

    // Round 69 + Wave 3 fix: compute giver's win rate EXCLUDING the contaminated
    // pair. Subtract giver_wins_vs_receiver when provided and clamp to [0, 1] so
    // the rate can never exceed 1.0 even against legacy RPC payloads.
    const handsExcludingPair = giverTotalHands - handsTogether;
    const winsExcludingPair =
      row.giver_wins_vs_receiver != null
        ? Math.max(0, giverTotalWins - Number(row.giver_wins_vs_receiver))
        : Math.max(0, giverTotalWins);
    const giverWinRateExcludingPair =
      handsExcludingPair > 0
        ? Math.min(1, Math.max(0, winsExcludingPair / handsExcludingPair))
        : 0;
    const severity = giverWinRateExcludingPair >= 0.5 ? 'critical' : 'high';

    for (const playerId of [giver, receiver]) {
      const counterparty = playerId === giver ? receiver : giver;
      const role = playerId === giver ? 'giver' : 'receiver';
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
            hands_together: handsTogether,
            giver_loss_ratio: Number(lossRatio.toFixed(3)),
            net_chips_transferred: Math.round(netTransfer),
            giver_win_rate_excluding_pair: Number(giverWinRateExcludingPair.toFixed(3)),
            window_hours: WINDOW_HOURS,
          }),
          status: 'open',
        },
      });
    }
  }

  // Batched dedupe SELECT + bulk INSERT (replaces N+1 per-player serial queries).
  let incompleteWrites = false;
  if (candidates.length > 0 && deadlineHit) {
    incompleteWrites = true;
  } else if (candidates.length > 0) {
    const uniquePlayerIds = [...new Set(candidates.map((cand) => cand.playerId))];
    // Round 69 fix preserved: dedupe by (player_id, flag_type, counterparty_user_id)
    // so a multi-target dumper gets a separate flag per receiver.
    const existingPairs = new Set<string>();
    const dedupedPlayers = new Set<string>();

    for (let i = 0; i < uniquePlayerIds.length; i += FLAG_BATCH_SIZE) {
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        deadlineHit = true;
        incompleteWrites = true;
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
          incompleteWrites = true;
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
    } else if (toInsert.length > 0 && deadlineHit) {
      incompleteWrites = true;
    } else if (toInsert.length > 0) {
      for (let i = 0; i < toInsert.length; i += FLAG_BATCH_SIZE) {
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) {
          deadlineHit = true;
          incompleteWrites = true;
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
            incompleteWrites = true;
            break;
          }
          result.errors.push(`bulk insert (${batch.length} rows): ${(err as Error).message}`);
        }
      }
    }
  }

  const ok = result.errors.length === 0 && !incompleteWrites;
  const payload = {
    ok,
    detector_rpc: 'detect_chip_dump_v1',
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    window_hours: WINDOW_HOURS,
    window: { start: since, end: until },
    window_overridden: scanWindow.overridden,
    hands_scanned: handsScanned,
    hands_truncated: handsTruncated,
    deadline_hit: deadlineHit,
    duration_ms: Date.now() - startedMs,
    dry_run: scanWindow.dryRun,
    ...result,
  };
  return ok ? c.json(payload) : c.json(payload, 503);
}
