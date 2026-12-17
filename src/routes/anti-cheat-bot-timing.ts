/**
 * GET/POST /cron/anti-cheat-bot-timing
 *
 * Phase X7.4 — closes P0-E2 + PB-BETTER-4.
 *
 * Cadence: hourly.
 *
 * Detector goal: identify users whose action timing is too consistent to be
 * human. Real humans' inter-action delay has a positive standard deviation
 * — they pause to think, look at chat, refill their drink. Bots running an
 * action policy hit the server within a tight ms window.
 *
 * Execution path (Wave 2 DB + Workers hardening, 2026-12-16):
 *   Aggregates per-hand sorted per-user action timing deltas inside Postgres
 *   via `public.detect_bot_timing_v1(p_since, p_until, p_max_hands)` (2.43s /
 *   0 temp spill in production EXPLAIN, replacing 40 serial PostgREST JSONB
 *   pages that took 49s+ over the network).
 *
 * Flag thresholds:
 *   - critical = std-dev < 50ms over 1000+ actions
 *   - high     = std-dev < 100ms over 500+ actions
 *   - medium   = std-dev < 150ms over 200+ actions
 *
 * Per Tier-E v1: FLAG-ONLY. Auto-block deferred to v1.1 after we tune the
 * false-positive rate from real flag data.
 *
 * Auth: /cron/* middleware chain.
 */
import type { Context } from 'hono';
import { getSupabase, getSupabaseWithTimeout } from '../lib/supabase.js';
import { resolveScanWindow, ScanWindowError, dedupeSinceFor } from '../lib/scanWindow.js';
import { DeadlineExceededError, withDeadline } from '../lib/withDeadline.js';

const LOOKBACK_DAYS = 7;
const FLAG_DEDUPE_HOURS = 24;
export const MAX_SCAN_HANDS = 20_000;
export const DEADLINE_MS = 90_000;
/** Slightly above Postgres detect_bot_timing_v1 statement_timeout='30s'. */
export const RPC_DEADLINE_MS = 35_000;
export const FLAG_BATCH_SIZE = 100;

interface BotTimingRpcRow {
  user_id: string;
  sample_count: number | string;
  mean_ms: number | string;
  std_ms: number | string;
  hands_scanned: number | string;
}

interface ScanResult {
  users_scanned: number;
  flags_written: number;
  flags_skipped_existing: number;
  errors: string[];
}

interface BotTimingFlagRow {
  player_id: string;
  flag_type: 'bot_timing';
  severity: 'medium' | 'high' | 'critical';
  reason: string;
  status: 'open';
}

export async function antiCheatBotTiming(c: Context) {
  const supabase = getSupabase();
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const deadlineAt = startedMs + DEADLINE_MS;

  let scanWindow;
  try {
    scanWindow = await resolveScanWindow(c, LOOKBACK_DAYS * 24);
  } catch (err) {
    if (err instanceof ScanWindowError) return c.json({ ok: false, error: err.message }, 400);
    throw err;
  }
  const since = scanWindow.start.toISOString();
  const until = scanWindow.end.toISOString();
  const dedupeSince = dedupeSinceFor(scanWindow, FLAG_DEDUPE_HOURS).toISOString();

  const result: ScanResult = {
    users_scanned: 0,
    flags_written: 0,
    flags_skipped_existing: 0,
    errors: [],
  };

  let rpcRows: BotTimingRpcRow[] = [];
  let deadlineHit = false;
  try {
    const remainingForRpc = Math.max(0, deadlineAt - Date.now());
    const rpcClient = getSupabaseWithTimeout(RPC_DEADLINE_MS);
    const { data, error: rpcErr } = await withDeadline(
      rpcClient.rpc('detect_bot_timing_v1', {
        p_since: since,
        p_until: until,
        p_max_hands: MAX_SCAN_HANDS,
      } as Record<string, unknown>),
      Math.min(RPC_DEADLINE_MS, remainingForRpc),
      'detect_bot_timing_v1 RPC',
    );
    if (rpcErr) {
      result.errors.push(`detect_bot_timing_v1: ${rpcErr.message}`);
      return c.json({ ok: false, started_at: startedAt, ...result }, 500);
    }
    rpcRows = (data ?? []) as BotTimingRpcRow[];
    if (Date.now() >= deadlineAt) deadlineHit = true;
  } catch (err) {
    result.errors.push(
      `detect_bot_timing_v1: ${err instanceof Error ? err.message : 'rpc failed'}`,
    );
    return c.json({ ok: false, started_at: startedAt, ...result }, 500);
  }

  const handsScanned = Number(rpcRows[0]?.hands_scanned ?? 0);
  const handsTruncated = handsScanned >= MAX_SCAN_HANDS;

  const candidates: BotTimingFlagRow[] = [];
  for (const row of rpcRows) {
    const userId = String(row.user_id ?? '');
    if (!userId) continue;
    const sampleCount = Number(row.sample_count ?? 0);
    const mean = Number(row.mean_ms ?? 0);
    const std = Number(row.std_ms ?? 0);
    if (sampleCount < 200) continue;
    result.users_scanned += 1;

    let severity: 'medium' | 'high' | 'critical' | null = null;
    if (std < 50 && sampleCount >= 1000) severity = 'critical';
    else if (std < 100 && sampleCount >= 500) severity = 'high';
    else if (std < 150 && sampleCount >= 200) severity = 'medium';
    if (!severity) continue;

    candidates.push({
      player_id: userId,
      flag_type: 'bot_timing',
      severity,
      reason: JSON.stringify({
        detector: 'bot_action_timing_variance_v1',
        actions_sampled: sampleCount,
        mean_delta_ms: Math.round(mean),
        std_delta_ms: Math.round(std),
        lookback_days: LOOKBACK_DAYS,
      }),
      status: 'open',
    });
  }

  // Batched dedupe SELECT + bulk INSERT (replaces N+1 per-user serial queries).
  if (candidates.length > 0 && !deadlineHit) {
    const uniquePlayerIds = [...new Set(candidates.map((cand) => cand.player_id))];
    const existingPlayers = new Set<string>();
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
            .select('player_id')
            .in('player_id', chunk)
            .eq('flag_type', 'bot_timing')
            .eq('status', 'open')
            .gte('flagged_at', dedupeSince),
          remainingMs,
          `anti_cheat_flags bot_timing dedupe (${chunk.length} players)`,
        );
        if (dedupeErr) {
          result.errors.push(`dedupe batch: ${dedupeErr.message}`);
          continue;
        }
        for (const pid of chunk) dedupedPlayers.add(pid);
        for (const row of (existing ?? []) as Array<{ player_id?: string | null }>) {
          if (row.player_id) existingPlayers.add(row.player_id);
        }
      } catch (err) {
        if (err instanceof DeadlineExceededError) {
          deadlineHit = true;
          break;
        }
        result.errors.push(`dedupe batch: ${(err as Error).message}`);
      }
    }

    const toInsert: BotTimingFlagRow[] = [];
    for (const cand of candidates) {
      if (!dedupedPlayers.has(cand.player_id)) continue;
      if (existingPlayers.has(cand.player_id)) {
        result.flags_skipped_existing += 1;
        continue;
      }
      existingPlayers.add(cand.player_id);
      toInsert.push(cand);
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
            `anti_cheat_flags bot_timing insert (${batch.length} rows)`,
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
    detector_rpc: 'detect_bot_timing_v1',
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    lookback_days: LOOKBACK_DAYS,
    window: { start: since, end: until },
    window_overridden: scanWindow.overridden,
    hands_scanned: handsScanned,
    hands_truncated: handsTruncated,
    deadline_hit: deadlineHit,
    duration_ms: Date.now() - startedMs,
    dry_run: scanWindow.dryRun,
    ...result,
  });
}
