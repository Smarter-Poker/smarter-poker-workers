/**
 * Supabase client — service-role, server-side only.
 * Identical pattern to World Hub's src/lib/supabaseServerClient.js
 * lazy-init to prevent module-scope env var crashes when envs haven't
 * loaded yet (e.g., during Docker boot).
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { inspectEnvValueHygiene } from './envHygiene.js';
import { resolveSupabaseSecretKey } from './supabaseSecretKey.js';

let cached: SupabaseClient | null = null;
const cachedByTimeout = new Map<number, SupabaseClient>();

/**
 * Per-request ceiling for every PostgREST call this process makes.
 *
 * WHY (2026-09-04). The collusion scan gave its READ a wall-clock budget and
 * nothing else - not the horse lookup, not the findings insert, not the RPC
 * that advances the mark. This client had no timeout of any kind, so a call
 * that never came back hung the whole handler forever. The symptom is a row
 * stuck at `running` in cron_execution_log with no error, no log line and no
 * clue which call it was on, until the stale sweeper marks it `killed` half an
 * hour later. That is the same shape as the outage this scan was rewritten to
 * fix, one layer down: not slow, never finished, and nothing said so.
 *
 * Twenty seconds is far above anything measured here - the slowest observed
 * PostgREST call in this workload is a 300-id profiles lookup at 695ms, and a
 * 1,000-row page of hand_history is under 900ms from a laptop - and far below
 * the dispatcher's 120s client timeout, so a stuck call now surfaces as a
 * failed run inside the window the dispatcher is watching.
 *
 * IT TIMES OUT, IT NEVER RETRIES. An aborted request may already have
 * executed on the server, and replaying a write is a money-integrity hazard
 * (Club Arena CLAUDE.md section 2, the PGRST002 note: retry only
 * pre-execution 503s, never anything that may have run). A timeout here is a
 * loud failure, which is the whole point; it is not a recovery.
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
/**
 * Upper bound for explicit per-client RPC timeouts (e.g. analytical SQL RPCs
 * whose Postgres `statement_timeout = '30s'` runs 23-24s on cold TOAST reads).
 * Keeps client HTTP timeout safely above the DB statement_timeout so Postgres
 * fails cleanly before TCP disconnect while staying well under the 120s cron
 * dispatcher ceiling.
 */
export const MAX_RPC_REQUEST_TIMEOUT_MS = 45_000;
/**
 * FIFO cache ceiling for distinct explicit-timeout clients so varying or
 * dynamic timeout arguments cannot grow `cachedByTimeout` unboundedly.
 */
export const MAX_CACHED_TIMEOUT_CLIENTS = 8;

/**
 * Read at CALL time, not at import time. A constant evaluated when the module
 * first loads is read before anything can set it - which is how the first
 * version of the test for this passed a 40ms override to a client that was
 * still using 20 seconds, and hung.
 */
function requestTimeoutMs(): number {
  const raw = Number(process.env.SUPABASE_REQUEST_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_REQUEST_TIMEOUT_MS;
}

export function clampRpcTimeoutMs(timeoutMs: number): number {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return DEFAULT_REQUEST_TIMEOUT_MS;
  return Math.min(Math.max(Math.round(timeoutMs), 1), MAX_RPC_REQUEST_TIMEOUT_MS);
}

type FetchInput = Parameters<typeof fetch>[0];

export async function fetchWithTimeout(
  input: FetchInput,
  init?: RequestInit,
  fetchImpl: typeof fetch = fetch,
  timeoutMsOverride?: number,
): Promise<Response> {
  const ms =
    timeoutMsOverride !== undefined ? clampRpcTimeoutMs(timeoutMsOverride) : requestTimeoutMs();
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ms);
  timer.unref?.();
  const callerSignal = init?.signal ?? undefined;
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, controller.signal])
    : controller.signal;
  try {
    return await fetchImpl(input, { ...init, signal });
  } catch (err) {
    if (timedOut && err instanceof Error && err.name === 'AbortError') {
      const url =
        typeof input === 'string' ? input : String((input as { url?: string }).url ?? input);
      // Say WHICH call and for HOW LONG. The whole reason this exists is that
      // the previous failure mode named neither.
      throw new Error(
        `supabase request exceeded ${ms}ms and was aborted: ` +
          `${url.split('?')[0]}`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export function resetSupabaseForTest(): void {
  cached = null;
  cachedByTimeout.clear();
}

function resolveValidatedSupabaseConfig(): { url: string; key: string } {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
  // This app's own named secret key is preferred (lib/supabaseSecretKey.ts).
  const key = resolveSupabaseSecretKey(process.env).key;

  if (!url) throw new Error('[supabase] SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL) not set');
  const urlIssues = inspectEnvValueHygiene(url);
  if (urlIssues.length > 0) {
    throw new Error(`[supabase] SUPABASE_URL is malformed (${urlIssues.join(',')})`);
  }
  if (!key) throw new Error('[supabase] SUPABASE_SECRET_KEY or SUPABASE_SERVICE_ROLE_KEY not set');
  if (key.startsWith('sb_publishable_')) {
    throw new Error('[supabase] refusing publishable key where server secret key is required');
  }
  const rawKey =
    resolveSupabaseSecretKey(process.env).source === 'secret'
      ? process.env.SUPABASE_SECRET_KEY
      : process.env.SUPABASE_SERVICE_ROLE_KEY;
  const keyIssues = inspectEnvValueHygiene(rawKey);
  if (keyIssues.length > 0) {
    throw new Error(`[supabase] Supabase server key is malformed (${keyIssues.join(',')})`);
  }
  return { url, key };
}

export function getSupabase(): SupabaseClient {
  if (cached) return cached;
  const { url, key } = resolveValidatedSupabaseConfig();
  cached = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: fetchWithTimeout },
  });
  return cached;
}

/**
 * Returns a cached service-role Supabase client whose per-request HTTP abort
 * ceiling is explicitly set to `clampRpcTimeoutMs(timeoutMs)` (capped at
 * `MAX_RPC_REQUEST_TIMEOUT_MS`). Use for read-only analytical SQL RPCs whose
 * Postgres `statement_timeout` exceeds `DEFAULT_REQUEST_TIMEOUT_MS` (20s).
 */
export function getSupabaseWithTimeout(timeoutMs: number): SupabaseClient {
  const clamped = clampRpcTimeoutMs(timeoutMs);
  const existing = cachedByTimeout.get(clamped);
  if (existing) return existing;
  const { url, key } = resolveValidatedSupabaseConfig();
  const client = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: (input, init) => fetchWithTimeout(input, init, fetch, clamped),
    },
  });
  if (cachedByTimeout.size >= MAX_CACHED_TIMEOUT_CLIENTS) {
    const oldestKey = cachedByTimeout.keys().next().value;
    if (oldestKey !== undefined) cachedByTimeout.delete(oldestKey);
  }
  cachedByTimeout.set(clamped, client);
  return client;
}
