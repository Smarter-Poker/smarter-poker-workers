/**
 * GET/POST /cron/horses-social-all
 *
 * Ported from pages/api/cron/horses-social-all.js (93 LOC).
 *
 * Hourly (Fleet Content Programme phase 1, 2026-09-05): orchestrates likes
 * + comments + replies + reactions + DMs in sequence.
 *
 * Deadline is 540s. It was 55s, a Vercel-era relic, and with likePosts
 * sleeping 0.5-2s per active horse it was never enough: every fire on
 * record spent the whole budget in likes and skipped comments, replies and
 * reactions. The dispatcher gives this route 600s.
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
  try {
    if (!(await engineEnabled())) {
      return c.json({
        success: true,
        skipped: 'engine_disabled',
        timestamp: new Date().toISOString(),
      });
    }

    const deadline = Date.now() + 540_000;
    const results: {
      liked: number;
      commented: number;
      replied: number;
      reacted: number;
      dm: number;
      skipped: string[];
      timestamp: string;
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
      skip_reasons: {},
      step_ms: {},
    };

    // Load the active fleet roster once for all four social steps instead of
    // repeating 4x paginated loadFleet() scans inside one hourly fire.
    let sharedFleet: Awaited<ReturnType<typeof loadFleet>> | undefined;
    try {
      sharedFleet = await loadFleet();
    } catch {
      sharedFleet = undefined;
    }

    // 2026-09-21 (D2): the switch is re-read between steps as well as inside
    // each step's loop, so an engine turned off mid-run starts no new step.
    const stillOn = async (next: string): Promise<boolean> => {
      if (await engineEnabled()) return true;
      results.stopped = `engine_disabled_before_${next}`;
      return false;
    };
    // Why each step did not write (caps, liveness, fail-closed reads, switch).
    const keepSkips = (step: string, r: unknown): void => {
      const s = (r as { skip_reasons?: Record<string, number> } | null)?.skip_reasons;
      if (s && Object.keys(s).length) results.skip_reasons![step] = s;
    };
    const timed = async <T>(step: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T | null> => {
      const t0 = Date.now();
      const out = await withDeadline(fn, deadline, step);
      results.step_ms![step] = Date.now() - t0;
      return out;
    };

    const likeResult = await timed('likes', (signal) => likePosts(40, true, sharedFleet, signal));
    results.liked = (likeResult as { liked?: number } | null)?.liked ?? 0;
    if (!likeResult) results.skipped.push('likes');
    keepSkips('likes', likeResult);

    if (!(await stillOn('comments'))) return c.json({ success: true, ...results });
    const commentResult = await timed('comments', (signal) => commentOnPosts(20, true, sharedFleet, signal));
    const cr = commentResult as {
      commented?: number; avg_relevance?: number; below_floor?: number;
      stale_drafts?: number; skipped_no_content?: number;
    } | null;
    results.commented = cr?.commented ?? 0;
    // Phase 2 telemetry. The engine has returned these since the phase
    // shipped and this route was dropping them on the floor, so
    // cron_execution_log showed a comment count and nothing about whether the
    // words matched the post (found in the verification pass, 2026-09-06).
    if (cr) {
      results.comment_relevance = cr.avg_relevance ?? 0;
      results.comment_below_floor = cr.below_floor ?? 0;
      results.comment_stale = cr.stale_drafts ?? 0;
      results.comment_skipped = cr.skipped_no_content ?? 0;
    }
    if (!commentResult) results.skipped.push('comments');
    keepSkips('comments', commentResult);

    if (!(await stillOn('replies'))) return c.json({ success: true, ...results });
    const replyResult = await timed('replies', (signal) => replyToComments(12, sharedFleet, signal));
    const rr = replyResult as { replied?: number; reply_reasons?: Record<string, number> } | null;
    results.replied = rr?.replied ?? 0;
    // Which rule allowed each reply: the thread engine's decisions, visible.
    if (rr?.reply_reasons) results.reply_reasons = rr.reply_reasons;
    if (!replyResult) results.skipped.push('replies');
    keepSkips('replies', replyResult);

    if (!(await stillOn('reactions'))) return c.json({ success: true, ...results });
    const reactResult = await timed('reactions', (signal) => reactToComments(20, sharedFleet, signal));
    results.reacted = (reactResult as { reacted?: number } | null)?.reacted ?? 0;
    if (!reactResult) results.skipped.push('reactions');
    keepSkips('reactions', reactResult);

    if (!(await stillOn('DMs'))) return c.json({ success: true, ...results });
    const dmResult = await timed('DMs', (signal) => processDirectMessages({ signal }));
    if (!dmResult) results.skipped.push('DMs');
    results.dm = (dmResult as { replied?: number } | null)?.replied ?? 0;
    keepSkips('DMs', dmResult);

    return c.json({ success: true, ...results });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[horses-social-all] fatal:', msg);
    return c.json({ success: false, error: msg }, 500);
  }
}
