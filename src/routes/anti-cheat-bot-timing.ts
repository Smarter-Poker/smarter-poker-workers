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
 * Signal: per user, collect last 100 action timestamps from
 * hand_history.actions[] over the last 7 days. Compute std-dev of
 * delta-between-action-and-prior-action. Flag thresholds:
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
import { getSupabase } from '../lib/supabase.js';
import { resolveScanWindow, ScanWindowError, dedupeSinceFor } from '../lib/scanWindow.js';
import { pagedSelectKeyset, type KeysetRow } from '../lib/pagedSelectKeyset.js';
import { DeadlineExceededError, withDeadline } from '../lib/withDeadline.js';
import { BotTimingAccumulator, timingStats, type TimingHand } from '../lib/integrityScanAccumulators.js';

const LOOKBACK_DAYS = 7;
const FLAG_DEDUPE_HOURS = 24;
const MAX_SCAN_HANDS = 20_000;
/**
 * 500-row pages halve per-query JSONB detoasting and incremental-sort pressure
 * on `hand_history.actions` so every page finishes well under PostgREST's 8s
 * statement timeout.
 */
export const SCAN_PAGE_SIZE = 500;
export const DEADLINE_MS = 90_000;
export const READ_BUDGET_MS = 60_000;
const PAGE_DEADLINE_MS = 15_000;
export const FLAG_BATCH_SIZE = 100;

type TimingKeysetHand = TimingHand & KeysetRow;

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

  const accumulator = new BotTimingAccumulator();
  let handsScanned = 0;
  let handsTruncated = false;
  let hitBudget = false;
  let deadlineHit = false;
  let keysetPagesCount = 0;
  let cursorEnd: string | null = null;
  try {
    // Descending keyset cursor on (created_at, id) reads the newest MAX_SCAN_HANDS
    // via idx_hand_history_created in O(page) without OFFSET timeouts (Dec 15-16).
    const remainingForRead = Math.max(0, deadlineAt - Date.now());
    const paged = await pagedSelectKeyset<TimingKeysetHand>(
      (beforeCreatedAt, beforeId) => {
        let q = supabase
          .from('hand_history')
          .select('id, actions, ended_at, created_at')
          .gte('created_at', since)
          .not('actions', 'is', null);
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

  // Every page has now been read successfully. Only sufficient statistics
  // remain; no finding is written from a partially failed scan.
  const candidates: BotTimingFlagRow[] = [];
  for (const [userId, moments] of accumulator.users) {
    if (moments.count < 200) continue;
    result.users_scanned += 1;

    const { mean, std } = timingStats(moments);
    let severity: 'medium' | 'high' | 'critical' | null = null;
    if (std < 50 && moments.count >= 1000) severity = 'critical';
    else if (std < 100 && moments.count >= 500) severity = 'high';
    else if (std < 150 && moments.count >= 200) severity = 'medium';
    if (!severity) continue;

    candidates.push({
      player_id: userId,
      flag_type: 'bot_timing',
      severity,
      reason: JSON.stringify({
        detector: 'bot_action_timing_variance_v1',
        actions_sampled: moments.count,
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
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    lookback_days: LOOKBACK_DAYS,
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
