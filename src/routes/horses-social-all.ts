/**
 * GET/POST /cron/horses-social-all
 *
 * Ported from pages/api/cron/horses-social-all.js (93 LOC).
 *
 * Hourly (Fleet Content Programme phase 1, 2026-09-05): orchestrates likes
 * + comments + replies + reactions + DMs within a strict <40s wall-clock budget.
 *
 * Root cause of prior 179-187s runs (fixed 2026-12-19):
 *   The route previously allowed 540s and executed all 5 steps purely
 *   sequentially without per-step budgets, while reactToComments/replyToComments
 *   had no attempt caps and push calls had no HTTP timeout. Now:
 *   - Strict route wall-clock budget: DEADLINE_MS = 40_000 with DEADLINE_RESERVE_MS = 3_000
 *   - Per-step wall-clock ceilings (STEP_BUDGET_MS) so no single step starves later steps
 *   - Bounded concurrent waves across disjoint tables:
 *       Wave 1 (concurrency 2): likes (social_likes) || comments (social_comments)
 *       Wave 2 (concurrency 3): replies (social_comments) || reactions (social_interactions) || DMs (social_messages)
 *   - Right-sized hourly batch caps (HOURLY_BATCH_CAPS)
 *
 * Auth: /cron/* middleware chain.
 */
import type { Context } from 'hono';
import {
  likePosts,
  commentOnPosts,
  replyToComments,
  reactToComments,
} from '../lib/content-engine/HorseSocialEngine.js';
import { processDirectMessages } from '../lib/content-engine/HorseMessengerEngine.js';
import { engineEnabled, loadFleet } from '../lib/content-engine/Fleet.js';

export const DEADLINE_MS = 40_000;
export const DEADLINE_RESERVE_MS = 3_000;
export const FLEET_LOAD_BUDGET_MS = 6_000;

export const STEP_BUDGET_MS = {
  likes: 14_000,
  comments: 16_000,
  replies: 12_000,
  reactions: 8_000,
  DMs: 6_000,
} as const;

export const HOURLY_BATCH_CAPS = {
  likes: 20,
  comments: 8,
  replies: 6,
  reactions: 12,
} as const;

export async function withDeadline<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  deadlineMs: number,
  label: string,
): Promise<T | null> {
  const remaining = deadlineMs - Date.now();
  if (remaining <= 2000) {
    console.warn(
      `[horses-social-all] [DEADLINE] Skipping ${label} — only ${Math.round(remaining / 1000)}s left`,
    );
    return null;
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = Promise.resolve().then(() => fn(controller.signal));
  // Absorb late rejections from aborted work after the deadline race settles.
  work.catch(() => {});
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`${label} hit deadline`);
          controller.abort(err);
          reject(err);
        }, remaining - 1000);
      }),
    ]);
  } catch (err) {
    if (!controller.signal.aborted) {
      controller.abort(err);
    }
    console.warn(
      `[horses-social-all] [DEADLINE] ${label}:`,
      err instanceof Error ? err.message : err,
    );
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function horsesSocialAll(c: Context) {
  const startedAt = Date.now();
  try {
    if (!(await engineEnabled())) {
      return c.json({
        success: true,
        skipped: 'engine_disabled',
        duration_ms: Date.now() - startedAt,
        deadline_ms: DEADLINE_MS,
        budget_hit: false,
        timestamp: new Date().toISOString(),
      });
    }

    const hardDeadline = startedAt + DEADLINE_MS - DEADLINE_RESERVE_MS;
    const results: {
      liked: number;
      commented: number;
      replied: number;
      reacted: number;
      dm: number;
      skipped: string[];
      timestamp: string;
      duration_ms: number;
      deadline_ms: number;
      budget_hit: boolean;
      comment_relevance?: number;
      comment_below_floor?: number;
      comment_stale?: number;
      comment_skipped?: number;
      reply_reasons?: Record<string, number>;
      skip_reasons?: Record<string, Record<string, number>>;
      step_ms?: Record<string, number>;
      stopped?: string;
    } = {
      liked: 0,
      commented: 0,
      replied: 0,
      reacted: 0,
      dm: 0,
      skipped: [],
      timestamp: new Date().toISOString(),
      duration_ms: 0,
      deadline_ms: DEADLINE_MS,
      budget_hit: false,
      skip_reasons: {},
      step_ms: {},
    };

    // Load the active fleet roster once for all four social steps under a short ceiling.
    let sharedFleet: Awaited<ReturnType<typeof loadFleet>> | undefined;
    try {
      const fleetDeadline = Math.min(hardDeadline, Date.now() + FLEET_LOAD_BUDGET_MS);
      sharedFleet = (await withDeadline(() => loadFleet(), fleetDeadline, 'loadFleet')) ?? undefined;
    } catch {
      sharedFleet = undefined;
    }

    // 2026-09-21 (D2): the switch is re-read between waves as well as inside
    // each step's loop, so an engine turned off mid-run starts no new wave.
    const stillOn = async (next: string): Promise<boolean> => {
      if (await engineEnabled()) return true;
      results.stopped = `engine_disabled_before_${next}`;
      return false;
    };
    const keepSkips = (step: string, r: unknown): void => {
      const s = (r as { skip_reasons?: Record<string, number> } | null)?.skip_reasons;
      if (s && Object.keys(s).length) results.skip_reasons![step] = s;
    };
    const timed = async <T>(
      step: keyof typeof STEP_BUDGET_MS,
      fn: (signal: AbortSignal) => Promise<T>,
    ): Promise<T | null> => {
      const t0 = Date.now();
      const stepDeadline = Math.min(hardDeadline, t0 + STEP_BUDGET_MS[step]);
      const out = await withDeadline(fn, stepDeadline, step);
      results.step_ms![step] = Date.now() - t0;
      if (out === null) results.budget_hit = true;
      return out;
    };

    // Wave 1 (bounded concurrency = 2, disjoint tables: social_likes vs social_comments)
    const [likeResult, commentResult] = await Promise.all([
      timed('likes', (signal) =>
        likePosts(HOURLY_BATCH_CAPS.likes, true, sharedFleet, signal),
      ),
      timed('comments', (signal) =>
        commentOnPosts(HOURLY_BATCH_CAPS.comments, true, sharedFleet, signal),
      ),
    ]);

    results.liked = (likeResult as { liked?: number } | null)?.liked ?? 0;
    if (!likeResult) results.skipped.push('likes');
    keepSkips('likes', likeResult);

    const cr = commentResult as {
      commented?: number;
      avg_relevance?: number;
      below_floor?: number;
      stale_drafts?: number;
      skipped_no_content?: number;
    } | null;
    results.commented = cr?.commented ?? 0;
    if (cr) {
      results.comment_relevance = cr.avg_relevance ?? 0;
      results.comment_below_floor = cr.below_floor ?? 0;
      results.comment_stale = cr.stale_drafts ?? 0;
      results.comment_skipped = cr.skipped_no_content ?? 0;
    }
    if (!commentResult) results.skipped.push('comments');
    keepSkips('comments', commentResult);

    if (!(await stillOn('replies'))) {
      results.duration_ms = Date.now() - startedAt;
      results.budget_hit = results.budget_hit || Date.now() >= hardDeadline;
      return c.json({ success: true, ...results });
    }

    // Wave 2 (bounded concurrency = 3, disjoint tables: social_comments vs social_interactions vs social_messages)
    const [replyResult, reactResult, dmResult] = await Promise.all([
      timed('replies', (signal) =>
        replyToComments(HOURLY_BATCH_CAPS.replies, sharedFleet, signal),
      ),
      timed('reactions', (signal) =>
        reactToComments(HOURLY_BATCH_CAPS.reactions, sharedFleet, signal),
      ),
      timed('DMs', (signal) => processDirectMessages({ signal })),
    ]);

    const rr = replyResult as { replied?: number; reply_reasons?: Record<string, number> } | null;
    results.replied = rr?.replied ?? 0;
    if (rr?.reply_reasons) results.reply_reasons = rr.reply_reasons;
    if (!replyResult) results.skipped.push('replies');
    keepSkips('replies', replyResult);

    results.reacted = (reactResult as { reacted?: number } | null)?.reacted ?? 0;
    if (!reactResult) results.skipped.push('reactions');
    keepSkips('reactions', reactResult);

    if (!dmResult) results.skipped.push('DMs');
    results.dm = (dmResult as { replied?: number } | null)?.replied ?? 0;
    keepSkips('DMs', dmResult);

    results.duration_ms = Date.now() - startedAt;
    results.budget_hit = results.budget_hit || Date.now() >= hardDeadline;
    return c.json({ success: true, ...results });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[horses-social-all] fatal:', msg);
    return c.json({ success: false, error: msg, duration_ms: Date.now() - startedAt }, 500);
  }
}
