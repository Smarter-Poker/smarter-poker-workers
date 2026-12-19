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
 * Execution path (2026-12-18):
 *   `public.detect_chip_dump_v2(p_since, p_until, p_max_hands)` reads the cash
 *   hands stored since its last run into an hourly rollup and answers for the
 *   window from that. It takes chips from hand_history.actions; v1 looked for
 *   players[].chips_invested, which the engine does not write, so it could not
 *   return a pair and this route reported hands_scanned 0 on a green run.
 *
 * Threshold, over both directions of the pair:
 *   - high     = the pair met in 30+ pots one of them won outright AND one lost
 *                at least 80% of those AND is down 5,000 chips or 100 big blinds
 *                net. The big-blind arm exists because the largest blind dealt is
 *                2: 5,000 chips alone is 2,500 big blinds in a day.
 *   - critical = same as high BUT giver's win rate vs everyone else >= 50%
 *                (the loss is targeted, not just a bad player)
 *   Measured 2026-12-18 over 24 hours (11,354 hands, 1,811 directed pairs): 0.
 *
 * A run that did not look is not a clean run: no scan receipt, hands without
 * chips, or a window the rollup does not hold all answer ok: false / 500.
 *
 * FLAG-ONLY. Both ids in the pair get an open row (a person reviews the pair
 * evidence in `reason`). The type is 'collusion', the one the operator review
 * queue files for a chip-dump pair. Never 'chip_dump': the table refuses it, and
 * Club Arena ends a Bankroll Challenge entry and refuses promo chips on an OPEN
 * row of that type, which would punish a player before anybody has looked.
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
const MIN_NET_BIG_BLINDS = 100;
const FLAG_TYPE = 'collusion';
export const MAX_SCAN_HANDS = 2_000;
export const MAX_CATCHUP_PASSES = 10;
export const CATCHUP_RESERVE_MS = 20_000;
export const DEADLINE_MS = 90_000;
/** Above detect_chip_dump_v2's own statement_timeout ('10s'), so Postgres answers first. */
export const RPC_DEADLINE_MS = 35_000;
export const FLAG_BATCH_SIZE = 100;

interface ChipDumpPair {
  giver: string;
  receiver: string;
  hands_together: number;
  giver_losses_to_receiver: number;
  receiver_losses_to_giver: number;
  net_transfer: number;
  net_transfer_bb: number;
  giver_total_hands: number;
  giver_total_wins: number;
}

interface ChipDumpRun {
  hands_scanned: number;
  hands_reconciled: number;
  chips_invested: number;
  scanned_from: string;
  scanned_through: string;
  catching_up: boolean;
  window_start: string;
  window_end: string;
  window_fully_covered: boolean;
  pairs_compared: number;
  pairs: ChipDumpPair[];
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
    flag_type: typeof FLAG_TYPE;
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

  let run: Partial<ChipDumpRun> = {};
  let deadlineHit = false;
  let totalHandsScanned = 0;
  let totalHandsReconciled = 0;
  let hasHandsReconciled = false;
  let totalChipsInvested = 0;
  let hasChipsInvested = false;
  let firstScannedFrom: string | null = null;
  let passes = 0;

  while (passes < MAX_CATCHUP_PASSES) {
    if (passes > 0 && deadlineAt - Date.now() < CATCHUP_RESERVE_MS) {
      break;
    }
    let step: Partial<ChipDumpRun> = {};
    try {
      const remainingForRpc = Math.max(0, deadlineAt - Date.now());
      const rpcClient = getSupabaseWithTimeout(RPC_DEADLINE_MS);
      const { data, error: rpcErr } = await withDeadline(
        rpcClient.rpc('detect_chip_dump_v2', {
          p_since: since,
          p_until: until,
          p_max_hands: MAX_SCAN_HANDS,
        } as Record<string, unknown>),
        Math.min(RPC_DEADLINE_MS, remainingForRpc),
        'detect_chip_dump_v2 RPC',
      );
      if (rpcErr) {
        result.errors.push(`detect_chip_dump_v2: ${rpcErr.message}`);
        return c.json({ ok: false, started_at: startedAt, passes_completed: passes, ...result }, 500);
      }
      step = (data ?? {}) as Partial<ChipDumpRun>;
      if (Date.now() >= deadlineAt) deadlineHit = true;
    } catch (err) {
      result.errors.push(
        `detect_chip_dump_v2: ${err instanceof Error ? err.message : 'rpc failed'}`,
      );
      return c.json({ ok: false, started_at: startedAt, passes_completed: passes, ...result }, 500);
    }

    // "I could not tell" is never a clean run.
    if (typeof step.hands_scanned !== 'number' || !Array.isArray(step.pairs)) {
      result.errors.push('detect_chip_dump_v2: no scan receipt returned');
      return c.json({ ok: false, started_at: startedAt, passes_completed: passes, ...result }, 500);
    }
    if (step.hands_scanned > 0 && !(Number(step.chips_invested) > 0)) {
      result.errors.push(`detect_chip_dump_v2: ${step.hands_scanned} hands scanned, no invested chips found`);
      return c.json(
        { ok: false, started_at: startedAt, hands_scanned: totalHandsScanned + step.hands_scanned, ...result },
        500,
      );
    }

    passes += 1;
    run = step;
    totalHandsScanned += step.hands_scanned;
    if (typeof step.hands_reconciled === 'number') {
      totalHandsReconciled += step.hands_reconciled;
      hasHandsReconciled = true;
    }
    if (typeof step.chips_invested === 'number') {
      totalChipsInvested += step.chips_invested;
      hasChipsInvested = true;
    }
    if (firstScannedFrom === null && typeof step.scanned_from === 'string') {
      firstScannedFrom = step.scanned_from;
    }

    if (deadlineHit || step.catching_up !== true || step.hands_scanned === 0) {
      break;
    }
  }

  const handsScanned = totalHandsScanned;
  // The rolling window is short of 24 hours only while the rollup is new or
  // catching up; an operator asking for a past window must not read a gap as clean.
  if (scanWindow.overridden && run.window_fully_covered !== true) {
    result.errors.push('detect_chip_dump_v2: the requested window is not fully covered by the rollup');
  }
  const pairs = Array.isArray(run.pairs) ? run.pairs : [];
  result.pairs_scanned = Number(run.pairs_compared ?? pairs.length);

  // Evaluate each aggregated pair against thresholds and build candidate flag rows.
  const candidates: ChipDumpFlagCandidate[] = [];
  for (const row of pairs) {
    const giver = String(row.giver ?? '');
    const receiver = String(row.receiver ?? '');
    if (!giver || !receiver || giver === receiver) continue;

    const handsTogether = Number(row.hands_together ?? 0);
    const giverLosses = Number(row.giver_losses_to_receiver ?? 0);
    const netTransfer = Number(row.net_transfer ?? 0);
    const netBigBlinds = Number(row.net_transfer_bb ?? 0);
    const giverTotalHands = Number(row.giver_total_hands ?? 0);
    const giverTotalWins = Number(row.giver_total_wins ?? 0);

    if (handsTogether < MIN_HANDS_TOGETHER) continue;
    const lossRatio = giverLosses / handsTogether;
    if (lossRatio < MIN_LOSS_RATIO) continue;
    if (netTransfer < MIN_NET_CHIPS && netBigBlinds < MIN_NET_BIG_BLINDS) continue;

    // Round 69 fix: compute giver's win rate EXCLUDING the contaminated pair.
    const handsExcludingPair = giverTotalHands - handsTogether;
    const winsExcludingPair = giverTotalWins - Number(row.receiver_losses_to_giver ?? 0);
    const giverWinRateExcludingPair =
      handsExcludingPair > 0 ? winsExcludingPair / handsExcludingPair : 0;
    const severity = giverWinRateExcludingPair >= 0.5 ? 'critical' : 'high';

    for (const playerId of [giver, receiver]) {
      const counterparty = playerId === giver ? receiver : giver;
      const role = playerId === giver ? 'giver' : 'receiver';
      candidates.push({
        playerId,
        counterparty,
        row: {
          player_id: playerId,
          flag_type: FLAG_TYPE,
          severity,
          reason: JSON.stringify({
            detector: 'chip_dump_pair_v3',
            role,
            counterparty_user_id: counterparty,
            hands_together: handsTogether,
            giver_loss_ratio: Number(lossRatio.toFixed(3)),
            net_chips_transferred: netTransfer,
            net_big_blinds_transferred: netBigBlinds,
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
            .eq('flag_type', FLAG_TYPE)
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
    detector_rpc: 'detect_chip_dump_v2',
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    window_hours: WINDOW_HOURS,
    window: { start: since, end: until },
    window_evaluated: {
      start: run.window_start ?? null,
      end: run.window_end ?? null,
      fully_covered: run.window_fully_covered ?? false,
    },
    window_overridden: scanWindow.overridden,
    hands_scanned: handsScanned,
    hands_reconciled: hasHandsReconciled ? totalHandsReconciled : (run.hands_reconciled ?? null),
    chips_invested: hasChipsInvested ? totalChipsInvested : (run.chips_invested ?? null),
    scanned_from: firstScannedFrom ?? run.scanned_from ?? null,
    scanned_through: run.scanned_through ?? null,
    passes_completed: passes,
    hands_truncated: run.catching_up ?? false,
    deadline_hit: deadlineHit,
    duration_ms: Date.now() - startedMs,
    dry_run: scanWindow.dryRun,
    ...result,
  });
}
