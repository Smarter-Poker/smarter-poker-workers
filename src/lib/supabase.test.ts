import { afterEach, describe, expect, it } from 'vitest';
import { fetchWithTimeout } from './supabase.js';

describe('fetchWithTimeout signal composition (incident e1f466ec)', () => {
  const savedTimeout = process.env.SUPABASE_REQUEST_TIMEOUT_MS;

  afterEach(() => {
    if (savedTimeout === undefined) delete process.env.SUPABASE_REQUEST_TIMEOUT_MS;
    else process.env.SUPABASE_REQUEST_TIMEOUT_MS = savedTimeout;
  });

  it('propagates caller AbortSignal cancellation to the underlying fetch instead of overwriting it', async () => {
    process.env.SUPABASE_REQUEST_TIMEOUT_MS = '20000';
    const caller = new AbortController();
    let seenSignal: AbortSignal | undefined;

    const fakeFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        seenSignal = init?.signal ?? undefined;
        seenSignal?.addEventListener('abort', () => {
          const err = new Error('caller aborted');
          err.name = 'AbortError';
          reject(err);
        }, { once: true });
      });

    const pending = fetchWithTimeout(
      'https://db.example.test/rest/v1/rpc/trivia_tournament_scheduler_tick',
      { signal: caller.signal },
      fakeFetch,
    );

    expect(seenSignal).toBeDefined();
    expect(seenSignal?.aborted).toBe(false);
    caller.abort();
    expect(seenSignal?.aborted).toBe(true);

    await expect(pending).rejects.toThrow('caller aborted');
  });

  it('still aborts with the explicit timeout message when the per-request ceiling expires first', async () => {
    process.env.SUPABASE_REQUEST_TIMEOUT_MS = '25';
    const caller = new AbortController();

    const fakeFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        }, { once: true });
      });

    await expect(
      fetchWithTimeout(
        'https://db.example.test/rest/v1/rpc/trivia_tournament_scheduler_tick?secret=drop',
        { signal: caller.signal },
        fakeFetch,
      ),
    ).rejects.toThrow(
      'supabase request exceeded 25ms and was aborted: https://db.example.test/rest/v1/rpc/trivia_tournament_scheduler_tick',
    );
  });
});
