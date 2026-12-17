import { afterEach, describe, expect, it } from 'vitest';
import {
  clampRpcTimeoutMs,
  DEFAULT_REQUEST_TIMEOUT_MS,
  fetchWithTimeout,
  getSupabase,
  getSupabaseWithTimeout,
  MAX_CACHED_TIMEOUT_CLIENTS,
  MAX_RPC_REQUEST_TIMEOUT_MS,
  resetSupabaseForTest,
} from './supabase.js';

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

  it('honors explicit per-RPC timeout overrides and clamps them at MAX_RPC_REQUEST_TIMEOUT_MS', async () => {
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(20_000);
    expect(MAX_RPC_REQUEST_TIMEOUT_MS).toBe(45_000);
    expect(clampRpcTimeoutMs(35_000)).toBe(35_000);
    expect(clampRpcTimeoutMs(120_000)).toBe(45_000);
    expect(clampRpcTimeoutMs(0)).toBe(20_000);

    process.env.SUPABASE_REQUEST_TIMEOUT_MS = '20000';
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
        'https://db.example.test/rest/v1/rpc/detect_chip_dump_v1',
        undefined,
        fakeFetch,
        30,
      ),
    ).rejects.toThrow(
      'supabase request exceeded 30ms and was aborted: https://db.example.test/rest/v1/rpc/detect_chip_dump_v1',
    );
  });
});

describe('getSupabase fail-closed env validation', () => {
  const saved = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
  };

  afterEach(() => {
    resetSupabaseForTest();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('refuses a publishable key or malformed server secret without leaking the key', () => {
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.SUPABASE_SECRET_KEY;
    process.env.SUPABASE_URL = 'https://example.supabase.co';
    const pubKey = ['sb', 'publishable', 'c'.repeat(24)].join('_');
    process.env.SUPABASE_SERVICE_ROLE_KEY = pubKey;
    expect(() => getSupabase()).toThrow(/refusing publishable key/);

    process.env.SUPABASE_SERVICE_ROLE_KEY = 'k'.repeat(24) + '\\n';
    expect(() => getSupabase()).toThrow(/malformed \(trailing_escaped_newline\)/);
    expect(() => getSupabaseWithTimeout(35_000)).toThrow(/malformed \(trailing_escaped_newline\)/);
  });

  it('caps cachedByTimeout at MAX_CACHED_TIMEOUT_CLIENTS (8) with FIFO eviction of the oldest key', () => {
    expect(MAX_CACHED_TIMEOUT_CLIENTS).toBe(8);
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.SUPABASE_SECRET_KEY;
    process.env.SUPABASE_URL = 'https://example.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'k'.repeat(32);

    const clients = Array.from({ length: MAX_CACHED_TIMEOUT_CLIENTS }, (_, i) =>
      getSupabaseWithTimeout(10_000 + i * 1_000),
    );
    // All 8 stay cached on repeat lookup.
    for (let i = 0; i < MAX_CACHED_TIMEOUT_CLIENTS; i++) {
      expect(getSupabaseWithTimeout(10_000 + i * 1_000)).toBe(clients[i]);
    }

    // Adding a 9th distinct timeout evicts only the oldest (10_000) FIFO.
    const ninth = getSupabaseWithTimeout(25_000);
    expect(getSupabaseWithTimeout(25_000)).toBe(ninth);
    for (let i = 1; i < MAX_CACHED_TIMEOUT_CLIENTS; i++) {
      expect(getSupabaseWithTimeout(10_000 + i * 1_000)).toBe(clients[i]);
    }
    const recreatedFirst = getSupabaseWithTimeout(10_000);
    expect(recreatedFirst).not.toBe(clients[0]);
    // Re-adding 10_000 evicted the next-oldest key (11_000).
    expect(getSupabaseWithTimeout(11_000)).not.toBe(clients[1]);
  });
});
