import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_CONSECUTIVE_XAI_FAILURES,
  THEME_CONCURRENCY,
  THEME_DEADLINE_MS,
  runTriviaThemeBackfill,
} from './trivia-quality-tools.js';

interface MockQuestion {
  id: string;
  question: string;
  category: string;
  subcategory: string | null;
}

function makeSupabaseMock(questions: MockQuestion[], remainingCount?: number) {
  const updates: Array<{ id: string; theme: string }> = [];
  const from = (table: string) => {
    expect(table).toBe('trivia_questions');
    return {
      select(_cols: string, opts?: { count?: string; head?: boolean }) {
        if (opts?.head) {
          return {
            is: async () => ({
              count: remainingCount ?? Math.max(0, questions.length - updates.length),
              error: null,
            }),
          };
        }
        return {
          is() {
            return {
              limit: async () => ({ data: questions, error: null }),
            };
          },
        };
      },
      update(payload: { theme: string }) {
        return {
          eq: async (_col: string, id: string) => {
            updates.push({ id, theme: payload.theme });
            return { error: null };
          },
        };
      },
    };
  };
  return {
    sb: { from } as never,
    updates,
  };
}

function makeQuestions(count: number, subcategory: string | null = null): MockQuestion[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `q-${i + 1}`,
    question: `Poker trivia question ${i + 1}?`,
    category: 'poker_history',
    subcategory,
  }));
}

function okResponse(theme: string): Response {
  return new Response(
    JSON.stringify({ choices: [{ message: { content: theme } }] }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('/cron/trivia-theme-backfill hardening', () => {
  it('enforces bounded concurrency (CONCURRENCY = 5) across xAI classification + DB updates', async () => {
    expect(THEME_CONCURRENCY).toBe(5);
    expect(THEME_DEADLINE_MS).toBe(180_000);
    expect(MAX_CONSECUTIVE_XAI_FAILURES).toBe(3);

    const { sb, updates } = makeSupabaseMock(makeQuestions(15));
    let inFlight = 0;
    let peakInFlight = 0;
    const fetchImpl = vi.fn(async () => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      return okResponse('wsop_main_event');
    }) as unknown as typeof fetch;

    const { status, body } = await runTriviaThemeBackfill({
      sb,
      apiKey: 'xai-test-key',
      fetchImpl,
    });

    expect(status).toBe(200);
    expect(peakInFlight).toBe(5);
    expect(fetchImpl).toHaveBeenCalledTimes(15);
    expect(updates).toHaveLength(15);
    expect(body).toMatchObject({
      ok: true,
      scanned: 15,
      attempted: 15,
      not_attempted: 0,
      themed: 15,
      failed: 0,
      xai_failures: 0,
      deadline_hit: false,
      circuit_open: false,
    });
  });

  it('uses det: and grok: fast paths without calling xAI', async () => {
    const questions: MockQuestion[] = [
      { id: 'q-det', question: 'GTO river spot', category: 'gto_theory', subcategory: 'det:river_sizing' },
      { id: 'q-grok', question: 'Famous bluff', category: 'famous_hands', subcategory: 'grok:Tom Dwan Bluff!' },
    ];
    const { sb, updates } = makeSupabaseMock(questions);
    const fetchImpl = vi.fn(async () => {
      throw new Error('fetch should not be called for det:/grok: fast paths');
    }) as unknown as typeof fetch;

    const { status, body } = await runTriviaThemeBackfill({
      sb,
      apiKey: 'xai-test-key',
      fetchImpl,
    });

    expect(status).toBe(200);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(updates).toEqual([
      { id: 'q-det', theme: 'gto_strategy' },
      { id: 'q-grok', theme: 'tom_dwan_bluff' },
    ]);
    expect(body).toMatchObject({ ok: true, themed: 2, failed: 0, deadline_hit: false, circuit_open: false });
  });

  it('stops cleanly at DEADLINE_MS = 180_000 and reports partial progress with deadline_hit: true', async () => {
    const { sb, updates } = makeSupabaseMock(makeQuestions(25));
    let clock = 1_700_000_000_000;
    const fetchImpl = vi.fn(async () => {
      clock += 45_000;
      return okResponse('tournament_strategy');
    }) as unknown as typeof fetch;

    const { status, body } = await runTriviaThemeBackfill({
      sb,
      apiKey: 'xai-test-key',
      fetchImpl,
      now: () => clock,
      deadlineMs: THEME_DEADLINE_MS,
      concurrency: 1,
    });

    expect(status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      scanned: 25,
      attempted: 4,
      not_attempted: 21,
      themed: 4,
      failed: 0,
      deadline_hit: true,
      circuit_open: false,
    });
    expect(updates).toHaveLength(4);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('opens the consecutive xAI failure circuit breaker after 3 failures and aborts early instead of burning 50 calls', async () => {
    const { sb, updates } = makeSupabaseMock(makeQuestions(50));
    const fetchImpl = vi.fn(async () => new Response('upstream unavailable', { status: 503 })) as unknown as typeof fetch;

    const { status, body } = await runTriviaThemeBackfill({
      sb,
      apiKey: 'xai-test-key',
      fetchImpl,
    });

    expect(status).toBe(503);
    expect(body).toMatchObject({
      ok: false,
      scanned: 50,
      themed: 0,
      failed: MAX_CONSECUTIVE_XAI_FAILURES,
      xai_failures: MAX_CONSECUTIVE_XAI_FAILURES,
      circuit_open: true,
      deadline_hit: false,
    });
    // With CONCURRENCY=5 and MAX_CONSECUTIVE_XAI_FAILURES=3, at most
    // CONCURRENCY + (MAX_CONSECUTIVE_XAI_FAILURES - 1) = 7 calls can start
    // before the 3rd failure opens the circuit (saving >= 43/50 calls).
    const maxAllowedCalls = THEME_CONCURRENCY + MAX_CONSECUTIVE_XAI_FAILURES - 1;
    expect(fetchImpl.mock.calls.length).toBeLessThanOrEqual(maxAllowedCalls);
    expect(Number(body.attempted)).toBeLessThanOrEqual(maxAllowedCalls);
    expect(Number(body.not_attempted)).toBeGreaterThanOrEqual(50 - maxAllowedCalls);
    // Outage never stamps generic fallback themes onto trivia_questions.
    expect(updates).toHaveLength(0);
  });

  it('resets the consecutive failure streak after an xAI success so transient errors do not trip the circuit', async () => {
    const { sb, updates } = makeSupabaseMock(makeQuestions(6));
    let call = 0;
    const fetchImpl = vi.fn(async () => {
      call += 1;
      // Fail 1, Fail 2, Succeed 3 (resets streak), Fail 4, Fail 5, Succeed 6
      if (call === 3 || call === 6) return okResponse('poker_rules');
      return new Response('rate limited', { status: 429 });
    }) as unknown as typeof fetch;

    const { status, body } = await runTriviaThemeBackfill({
      sb,
      apiKey: 'xai-test-key',
      fetchImpl,
      concurrency: 1,
    });

    expect(status).toBe(503);
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    expect(updates).toHaveLength(2);
    expect(body).toMatchObject({
      ok: false,
      scanned: 6,
      attempted: 6,
      not_attempted: 0,
      themed: 2,
      failed: 4,
      xai_failures: 4,
      circuit_open: false,
      deadline_hit: false,
    });
  });

  it('clears its per-request timeout timer on both xAI success and network failure (zero leaked timers)', async () => {
    vi.useFakeTimers();
    const { sb } = makeSupabaseMock(makeQuestions(2));
    let call = 0;
    const fetchImpl = vi.fn(async () => {
      call += 1;
      if (call === 1) return okResponse('cash_game');
      throw new Error('socket hang up');
    }) as unknown as typeof fetch;

    await runTriviaThemeBackfill({
      sb,
      apiKey: 'xai-test-key',
      fetchImpl,
      concurrency: 1,
    });

    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts in-flight siblings when 3 failures trip the circuit breaker without inflating failed/xai_failures past 3 and returns HTTP 503', async () => {
    const { sb, updates } = makeSupabaseMock(makeQuestions(12));
    let started = 0;
    const siblingAborted: boolean[] = [];

    const fetchImpl = vi.fn((_input: unknown, init?: RequestInit) => {
      started += 1;
      const idx = started;
      // First 3 lanes fail with HTTP 503; lanes 4 and 5 stay in-flight until aborted by the circuit breaker.
      if (idx <= 3) {
        return new Promise<Response>((resolve) => {
          setTimeout(() => resolve(new Response('upstream unavailable', { status: 503 })), 5);
        });
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => {
            siblingAborted.push(true);
            reject(init.signal?.reason ?? new Error('aborted'));
          },
          { once: true },
        );
      });
    }) as unknown as typeof fetch;

    const { status, body } = await runTriviaThemeBackfill({
      sb,
      apiKey: 'xai-test-key',
      fetchImpl,
      concurrency: 5,
    });

    expect(status).toBe(503);
    // Lanes 4-5 (plus any replacement calls claimed by lanes 1-2 before lane 3 trips the breaker)
    // are aborted via runController without inflating failed or xai_failures past 3.
    expect(siblingAborted.length).toBeGreaterThanOrEqual(2);
    expect(updates).toHaveLength(0);
    expect(body).toMatchObject({
      ok: false,
      circuit_open: true,
      deadline_hit: false,
      failed: 3,
      xai_failures: 3,
    });
  });

  it('keeps ok: true and HTTP 200 when a clean deadline expires during an in-flight xAI call', async () => {
    const { sb, updates } = makeSupabaseMock(makeQuestions(6));
    let call = 0;
    const fetchImpl = vi.fn((_input: unknown, init?: RequestInit) => {
      call += 1;
      if (call === 1) {
        return new Promise<Response>((resolve) => {
          setTimeout(() => resolve(okResponse('poker_rules')), 15);
        });
      }
      // Second call runs longer than the remaining run deadline and gets timed out by the clamped deadline.
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(init.signal?.reason ?? new Error('timeout')),
          { once: true },
        );
      });
    }) as unknown as typeof fetch;

    const { status, body } = await runTriviaThemeBackfill({
      sb,
      apiKey: 'xai-test-key',
      fetchImpl,
      deadlineMs: 50,
      concurrency: 1,
    });

    expect(status).toBe(200);
    expect(updates).toHaveLength(1);
    expect(body).toMatchObject({
      ok: true,
      themed: 1,
      failed: 0,
      xai_failures: 0,
      deadline_hit: true,
      circuit_open: false,
      errors: [],
    });
  });
});
