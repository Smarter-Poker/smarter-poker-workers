/**
 * GET/POST /cron/trivia-nightly-tournament
 *
 * Phase 6 owner of the nightly 8:00 PM America/Chicago Trivia tournament: the
 * ONE canonical OpenClaw job identity (`openclaw:trivia-nightly-tournament`).
 *
 * Each invocation: release control -> acquire the database lease (a fencing
 * token for this invocation only) -> call the authoritative tick until nothing
 * is due inside this invocation's budget -> release the lease. Every business
 * rule (schedule, horse population, bracket, advancement, settlement) lives in
 * the trivia_tournament_* database functions; this route only invokes them.
 *
 * - Another live owner holds the lease -> 200 { owner:false } (standby).
 * - The lease was taken over mid-run (stale fencing token) -> stop at once.
 * - Domain health fails (missing instance, short horse field, late start,
 *   stuck round, late settlement) or a tick step errors -> 500, so OpenClaw's
 *   CRITICAL_JOBS paging fires. HTTP success means the business outcome is OK.
 * - TRIVIA_TOURNAMENTS_ENABLED is not exactly 'true' -> 503, nothing is read.
 *   Horses join only when TRIVIA_TOURNAMENT_HORSES_ENABLED is also 'true'.
 *
 * Bounded waits (2026-11-30, incident 3371896d). OpenClaw gives this route 90
 * s. On 2026-11-30 it overran twice while trivia DDL stalled the database
 * (04:20-04:21 UTC) and returned 500 for a three-minute PostgREST PGRST002
 * storm (09:25-09:26 UTC). The client already aborts one request after 20 s,
 * but acquire + a 45 s tick loop + a final tick + release could still add up
 * past 90 s. Now every call runs inside one invocation deadline
 * (NIGHTLY_HARD_DEADLINE_MS) with a reserve kept for the release, each call is
 * raced against its own timer and aborted, and only a PostgREST 503 that
 * proves the request never executed (PGRST001/002/003) is retried, with
 * backoff, inside that deadline. A tick that times out or fails any other way
 * may have run; it is reported as a failure and never replayed.
 *
 * Auth: /cron/* middleware chain (IP allowlist + CRON secret).
 */
import type { Context } from 'hono';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { getSupabase } from '../lib/supabase.js';
import { resendSender, runNightlyEmailReminders } from './triviaNightlyEmailReminder.js';

export const NIGHTLY_ACQUIRE_RPC = 'trivia_tournament_scheduler_acquire';
export const NIGHTLY_TICK_RPC = 'trivia_tournament_scheduler_tick';
export const NIGHTLY_RELEASE_RPC = 'trivia_tournament_scheduler_release';
export const NIGHTLY_LEASE_SECONDS = 60;
export const NIGHTLY_BUDGET_MS = 45_000;
export const NIGHTLY_MAX_STEPS = 400;
export const NIGHTLY_MIN_POLL_MS = 250;
export const NIGHTLY_MAX_POLL_MS = 300_000;
/** The whole invocation ends inside this, well under OpenClaw's 90 s timeout. */
export const NIGHTLY_HARD_DEADLINE_MS = 75_000;
/** Acquire (and its pre-execution retries) must finish inside this. */
export const NIGHTLY_ACQUIRE_DEADLINE_MS = 20_000;
/** One database call never waits longer than this. */
export const NIGHTLY_CALL_TIMEOUT_MS = 20_000;
/** Time kept back from the tick loop so the lease release always gets a turn. */
export const NIGHTLY_RELEASE_RESERVE_MS = 10_000;
/** A tick is not started with less than this left before the reserve. */
export const NIGHTLY_MIN_TICK_WINDOW_MS = 2_000;
export const NIGHTLY_RETRY_BACKOFF_MS = [250, 500, 1_000, 2_000, 4_000] as const;
/** PostgREST codes that answer before the request reaches the database. */
export const PRE_EXECUTION_UNAVAILABLE_CODES = new Set(['PGRST001', 'PGRST002', 'PGRST003']);

type Env = Record<string, string | undefined>;
type RpcError = { message: string; code?: string | null };
type RpcResult = { data: unknown; error: RpcError | null; status?: number };
export type NightlyRpc = (
  fn: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => PromiseLike<RpcResult>;
export type CallTimer = (ms: number, signal: AbortSignal) => Promise<void>;

/** True only for an error that proves the request never executed. */
export function isPreExecutionUnavailable(result: RpcResult): boolean {
  const code = result.error?.code ?? '';
  return PRE_EXECUTION_UNAVAILABLE_CODES.has(code)
    && (result.status === undefined || result.status === 503);
}

function realCallTimer(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  });
}

const TIMED_OUT: unique symbol = Symbol('timed_out');

type BoundedCall =
  | { kind: 'result'; result: RpcResult; attempts: number }
  | { kind: 'timeout'; attempts: number }
  | { kind: 'thrown'; message: string; attempts: number };

export function tournamentsReleased(env: Env = process.env): boolean {
  return env.TRIVIA_TOURNAMENTS_ENABLED === 'true';
}

export function tournamentHorsesReleased(env: Env = process.env): boolean {
  return tournamentsReleased(env) && env.TRIVIA_TOURNAMENT_HORSES_ENABLED === 'true';
}

export function nightlyHolderId(): string {
  const host = hostname().replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 60) || 'workers';
  return `workers:${host}:${process.pid}:${randomUUID()}`;
}

interface TickResult {
  healthy?: boolean;
  alerts?: unknown[];
  errors?: unknown[];
  actions?: Record<string, unknown>;
  next_poll_ms?: number;
}

export interface OwnerDeps {
  rpc: NightlyRpc;
  env: Env;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  holderId: string;
  budgetMs?: number;
  hardDeadlineMs?: number;
  callTimer?: CallTimer;
}

/**
 * One call, bounded by `deadlineAt`. Each attempt races the RPC against its own
 * timer and aborts the request when the timer wins. Only a pre-execution 503
 * is attempted again, after backoff, and only while time remains.
 */
async function boundedCall(
  deps: OwnerDeps,
  fn: string,
  args: Record<string, unknown>,
  deadlineAt: number,
): Promise<BoundedCall> {
  const timer = deps.callTimer ?? realCallTimer;
  let attempts = 0;
  for (;;) {
    const remaining = deadlineAt - deps.now();
    if (remaining <= 0) return { kind: 'timeout', attempts };
    attempts += 1;
    const controller = new AbortController();
    let outcome: RpcResult | typeof TIMED_OUT;
    try {
      const rpcPromise = Promise.resolve(deps.rpc(fn, args, controller.signal));
      // Observe late rejections (e.g., AbortError after the race timer wins) so
      // an aborted call never raises an unhandledRejection in Node.
      rpcPromise.catch(() => undefined);
      outcome = await Promise.race([
        rpcPromise,
        timer(Math.min(NIGHTLY_CALL_TIMEOUT_MS, remaining), controller.signal).then(() => TIMED_OUT),
      ]) as RpcResult | typeof TIMED_OUT;
    } catch (err) {
      controller.abort();
      return { kind: 'thrown', message: err instanceof Error ? err.message : String(err), attempts };
    }
    controller.abort();
    if (outcome === TIMED_OUT) return { kind: 'timeout', attempts };
    if (!isPreExecutionUnavailable(outcome)) return { kind: 'result', result: outcome, attempts };
    const backoff = NIGHTLY_RETRY_BACKOFF_MS[Math.min(attempts - 1, NIGHTLY_RETRY_BACKOFF_MS.length - 1)] ?? 4_000;
    if (deadlineAt - deps.now() <= backoff) return { kind: 'result', result: outcome, attempts };
    await deps.sleep(backoff);
  }
}

export interface OwnerOutcome {
  status: 200 | 500;
  body: Record<string, unknown>;
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function parseFencingToken(value: unknown): number | null {
  const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof parsed === 'number' && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

export async function runNightlyTournamentOwner(deps: OwnerDeps): Promise<OwnerOutcome> {
  const started = deps.now();
  const budget = deps.budgetMs ?? NIGHTLY_BUDGET_MS;
  const hardDeadlineAt = started + (deps.hardDeadlineMs ?? NIGHTLY_HARD_DEADLINE_MS);
  const acquireDeadlineAt = Math.min(started + NIGHTLY_ACQUIRE_DEADLINE_MS, hardDeadlineAt - NIGHTLY_RELEASE_RESERVE_MS);
  const acquireCall = await boundedCall(deps, NIGHTLY_ACQUIRE_RPC, {
    p_holder_id: deps.holderId,
    p_lease_seconds: NIGHTLY_LEASE_SECONDS,
  }, acquireDeadlineAt);
  if (acquireCall.kind !== 'result' || acquireCall.result.error) {
    const detail = acquireCall.kind === 'timeout'
      ? `acquire did not answer within ${NIGHTLY_ACQUIRE_DEADLINE_MS}ms`
      : acquireCall.kind === 'thrown' ? acquireCall.message : acquireCall.result.error?.message;
    return {
      status: 500,
      body: { ok: false, error: 'lease_unavailable', detail, attempts: acquireCall.attempts, ms: deps.now() - started },
    };
  }
  const acquired = acquireCall.result;
  const lease = acquired.data as { owner?: unknown; run_id?: unknown; fencing_token?: unknown } | null;
  if (!lease || (lease.owner !== true && lease.owner !== false) || !isUuid(lease.run_id)) {
    return { status: 500, body: { ok: false, error: 'invalid_lease_response' } };
  }
  if (lease.owner === false) {
    return { status: 200, body: { ok: true, owner: false, standby: true, runId: lease.run_id } };
  }
  const fencingToken = parseFencingToken(lease.fencing_token);
  if (fencingToken === null) {
    return { status: 500, body: { ok: false, error: 'invalid_lease_response' } };
  }

  let ticks = 0;
  let last: TickResult | null = null;
  let tickError: string | null = null;
  let releaseError: string | null = null;
  let fenced = false;
  try {
    for (;;) {
      const tickDeadlineAt = hardDeadlineAt - NIGHTLY_RELEASE_RESERVE_MS;
      // Not enough time to finish a tick: stop here rather than start one we
      // would have to abandon. This is the ordinary end of a budget, not an error.
      if (tickDeadlineAt - deps.now() < NIGHTLY_MIN_TICK_WINDOW_MS) break;
      const tickCall = await boundedCall(deps, NIGHTLY_TICK_RPC, {
        p_run_id: lease.run_id,
        p_fencing_token: fencingToken,
        p_horses_enabled: tournamentHorsesReleased(deps.env),
        p_max_steps: NIGHTLY_MAX_STEPS,
      }, tickDeadlineAt);
      ticks += 1;
      if (tickCall.kind === 'timeout') {
        // The tick may still be running in the database. Its outcome is
        // unknown, so it is reported and never sent again.
        tickError = 'tick_timeout_outcome_unknown';
        break;
      }
      if (tickCall.kind === 'thrown') {
        tickError = tickCall.message;
        break;
      }
      const tick = tickCall.result;
      if (tick.error) {
        fenced = /stale_fencing_token/.test(tick.error.message);
        tickError = fenced ? null : tick.error.message;
        break;
      }
      last = (tick.data ?? {}) as TickResult;
      const next = Number(last.next_poll_ms);
      if (!Number.isFinite(next) || next < NIGHTLY_MIN_POLL_MS || next > NIGHTLY_MAX_POLL_MS) {
        tickError = 'invalid_next_poll_ms';
        break;
      }
      if (
        next >= 60_000
        || deps.now() - started + next > budget
        || deps.now() + next + NIGHTLY_MIN_TICK_WINDOW_MS > tickDeadlineAt
      ) break;
      await deps.sleep(next);
    }
  } finally {
    if (!fenced) {
      try {
        const releaseCall = await boundedCall(deps, NIGHTLY_RELEASE_RPC, {
          p_run_id: lease.run_id,
          p_fencing_token: fencingToken,
        }, Math.max(hardDeadlineAt, deps.now() + NIGHTLY_MIN_TICK_WINDOW_MS));
        if (releaseCall.kind === 'timeout') throw new Error('release_timeout');
        if (releaseCall.kind === 'thrown') throw new Error(releaseCall.message);
        const released = releaseCall.result;
        if (released.error) {
          releaseError = released.error.message;
        } else if ((released.data as { released?: unknown } | null)?.released !== true) {
          releaseError = 'release_not_confirmed';
        }
      } catch (err) {
        releaseError = err instanceof Error ? err.message : String(err);
      }
    }
  }

  if (fenced) {
    // Another owner took over; this invocation stops without acting further.
    return { status: 200, body: { ok: true, owner: false, fenced: true, ticks } };
  }
  const errors = Array.isArray(last?.errors) ? [...last.errors] : [];
  if (tickError) errors.push({ step: 'tick', error: tickError });
  if (releaseError) errors.push({ step: 'release', error: releaseError });
  const healthy = tickError === null && releaseError === null && last?.healthy === true;
  return {
    status: healthy ? 200 : 500,
    body: {
      ok: healthy,
      owner: true,
      fencingToken,
      ticks,
      healthy: last?.healthy ?? false,
      alerts: last?.alerts ?? [],
      errors,
      actions: last?.actions ?? {},
      ms: deps.now() - started,
    },
  };
}

export async function triviaNightlyTournament(c: Context) {
  c.header('Cache-Control', 'no-store');
  if (!tournamentsReleased()) {
    c.header('Retry-After', '300');
    return c.json({ ok: false, error: 'tournaments_temporarily_unavailable' }, 503);
  }
  try {
    const supabase = getSupabase();
    // Backup email for entrants with no device alerts (2026-12-06). It runs
    // ALONGSIDE the owner, never in front of it: the owner starts at once and
    // the email step cannot delay the event start whatever the database or
    // Resend do. The step never throws and is bounded by its own budget.
    const resendKey = (process.env.RESEND_API_KEY ?? '').trim();
    const emailStep = resendKey
      ? runNightlyEmailReminders({
          rpc: async (fn, args, signal) => {
            const call = supabase.rpc(fn, args);
            const { data, error } = await (signal ? call.abortSignal(signal) : call);
            return { data, error };
          },
          send: resendSender(resendKey),
          from: (process.env.TRIVIA_EMAIL_FROM ?? '').trim() || undefined,
        })
      : null;
    const outcome = await runNightlyTournamentOwner({
      rpc: (fn, args, signal) => {
        const call = supabase.rpc(fn, args);
        return signal ? call.abortSignal(signal) : call;
      },
      env: process.env,
      now: Date.now,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      holderId: nightlyHolderId(),
    });
    console.log(JSON.stringify({ event: 'trivia_nightly_tournament', status: outcome.status, ...outcome.body }));
    if (emailStep) {
      const [settled] = await Promise.allSettled([emailStep]);
      const email = settled.status === 'fulfilled' ? settled.value : { error: String(settled.reason) };
      if (('claimed' in email && email.claimed > 0) || email.error
          || ('unmarked' in email && email.unmarked > 0)) {
        console.log(JSON.stringify({ event: 'trivia_nightly_email_reminder', ...email }));
      }
    }
    return c.json(outcome.body, outcome.status);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[trivia-nightly-tournament] unexpected:', message);
    return c.json({ ok: false, error: 'internal_error', detail: message }, 500);
  }
}
