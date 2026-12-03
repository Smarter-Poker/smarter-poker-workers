import { describe, expect, it } from 'vitest';
import {
  NIGHTLY_ACQUIRE_DEADLINE_MS,
  NIGHTLY_ACQUIRE_RPC,
  NIGHTLY_HARD_DEADLINE_MS,
  isPreExecutionUnavailable,
  NIGHTLY_MIN_POLL_MS,
  NIGHTLY_RELEASE_RPC,
  NIGHTLY_TICK_RPC,
  runNightlyTournamentOwner,
  tournamentHorsesReleased,
  tournamentsReleased,
  type NightlyRpc,
} from './trivia-nightly-tournament.js';

function harness(script: Record<string, Array<{ data?: unknown; error?: { message: string } | null }>>) {
  const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  let clock = 0;
  const rpc: NightlyRpc = async (fn, args) => {
    calls.push({ fn, args });
    const next = script[fn]?.shift()
      ?? (fn === NIGHTLY_RELEASE_RPC ? { data: { released: true } } : { data: { success: true } });
    return { data: next.data ?? null, error: next.error ?? null };
  };
  return {
    calls,
    deps: {
      rpc,
      env: { TRIVIA_TOURNAMENTS_ENABLED: 'true', TRIVIA_TOURNAMENT_HORSES_ENABLED: 'true' },
      now: () => clock,
      sleep: async (ms: number) => { clock += ms; },
      holderId: 'workers:test:1:abc',
    },
  };
}

const OWNER_RUN_ID = '00000000-0000-4000-8000-000000000001';
const STANDBY_RUN_ID = '00000000-0000-4000-8000-000000000002';
const OWNER = { data: { owner: true, run_id: OWNER_RUN_ID, fencing_token: 7 } };

describe('release controls', () => {
  it('only exact lowercase true enables, horses need both', () => {
    expect(tournamentsReleased({})).toBe(false);
    expect(tournamentsReleased({ TRIVIA_TOURNAMENTS_ENABLED: 'TRUE' })).toBe(false);
    expect(tournamentsReleased({ TRIVIA_TOURNAMENTS_ENABLED: 'true' })).toBe(true);
    expect(tournamentHorsesReleased({ TRIVIA_TOURNAMENT_HORSES_ENABLED: 'true' })).toBe(false);
    expect(tournamentHorsesReleased({ TRIVIA_TOURNAMENTS_ENABLED: 'true', TRIVIA_TOURNAMENT_HORSES_ENABLED: 'true' })).toBe(true);
  });
});

describe('runNightlyTournamentOwner', () => {
  it('stands by without ticking when another owner holds the lease', async () => {
    const h = harness({ [NIGHTLY_ACQUIRE_RPC]: [{ data: { owner: false, run_id: STANDBY_RUN_ID } }] });
    const out = await runNightlyTournamentOwner(h.deps);
    expect(out.status).toBe(200);
    expect(out.body.standby).toBe(true);
    expect(h.calls.map((c) => c.fn)).toEqual([NIGHTLY_ACQUIRE_RPC]);
  });

  it.each([
    null,
    {},
    { owner: false },
    { owner: false, run_id: 'not-a-uuid' },
    { owner: true, run_id: OWNER_RUN_ID },
    { owner: true, run_id: OWNER_RUN_ID, fencing_token: -1 },
  ])('rejects a malformed lease response without ticking (%j)', async (data) => {
    const h = harness({ [NIGHTLY_ACQUIRE_RPC]: [{ data }] });
    const out = await runNightlyTournamentOwner(h.deps);
    expect(out).toEqual({ status: 500, body: { ok: false, error: 'invalid_lease_response' } });
    expect(h.calls.map((c) => c.fn)).toEqual([NIGHTLY_ACQUIRE_RPC]);
  });

  it('ticks with the fencing token while the database asks for fast polls, then releases', async () => {
    const h = harness({
      [NIGHTLY_ACQUIRE_RPC]: [OWNER],
      [NIGHTLY_TICK_RPC]: [
        { data: { healthy: true, next_poll_ms: 2000 } },
        { data: { healthy: true, next_poll_ms: 2000 } },
        { data: { healthy: true, next_poll_ms: 60000 } },
      ],
    });
    const out = await runNightlyTournamentOwner(h.deps);
    expect(out.status).toBe(200);
    expect(out.body.ticks).toBe(3);
    const ticks = h.calls.filter((c) => c.fn === NIGHTLY_TICK_RPC);
    expect(ticks.every((c) => c.args.p_fencing_token === 7 && c.args.p_run_id === OWNER_RUN_ID)).toBe(true);
    expect(ticks[0].args.p_horses_enabled).toBe(true);
    expect(h.calls.at(-1)?.fn).toBe(NIGHTLY_RELEASE_RPC);
  });

  it('never exceeds its budget', async () => {
    const live = Array.from({ length: 100 }, () => ({ data: { healthy: true, next_poll_ms: 2000 } }));
    const h = harness({ [NIGHTLY_ACQUIRE_RPC]: [OWNER], [NIGHTLY_TICK_RPC]: live });
    const out = await runNightlyTournamentOwner({ ...h.deps, budgetMs: 45000 });
    expect(Number(out.body.ticks)).toBeLessThanOrEqual(23);
    expect(h.calls.at(-1)?.fn).toBe(NIGHTLY_RELEASE_RPC);
  });

  it('reports a failing business outcome as 500 (pages), not a green HTTP', async () => {
    const h = harness({
      [NIGHTLY_ACQUIRE_RPC]: [OWNER],
      [NIGHTLY_TICK_RPC]: [{ data: { healthy: false, alerts: [{ code: 'start_late' }], next_poll_ms: 60000 } }],
    });
    const out = await runNightlyTournamentOwner(h.deps);
    expect(out.status).toBe(500);
    expect(out.body.alerts).toEqual([{ code: 'start_late' }]);
  });

  it('fails after one tick when the database returns an invalid poll interval', async () => {
    const h = harness({
      [NIGHTLY_ACQUIRE_RPC]: [OWNER],
      [NIGHTLY_TICK_RPC]: [{ data: { healthy: true, next_poll_ms: NIGHTLY_MIN_POLL_MS - 1 } }],
    });
    const out = await runNightlyTournamentOwner(h.deps);
    expect(out.status).toBe(500);
    expect(out.body.ticks).toBe(1);
    expect(out.body.errors).toEqual([{ step: 'tick', error: 'invalid_next_poll_ms' }]);
    expect(h.calls.filter((c) => c.fn === NIGHTLY_TICK_RPC)).toHaveLength(1);
    expect(h.calls.at(-1)?.fn).toBe(NIGHTLY_RELEASE_RPC);
  });

  it('reports a lease-release RPC error instead of returning false success', async () => {
    const h = harness({
      [NIGHTLY_ACQUIRE_RPC]: [OWNER],
      [NIGHTLY_TICK_RPC]: [{ data: { healthy: true, next_poll_ms: 60_000 } }],
      [NIGHTLY_RELEASE_RPC]: [{ error: { message: 'release transport failed' } }],
    });
    const out = await runNightlyTournamentOwner(h.deps);
    expect(out.status).toBe(500);
    expect(out.body.errors).toEqual([{ step: 'release', error: 'release transport failed' }]);
  });

  it('requires the database to confirm that the lease was released', async () => {
    const h = harness({
      [NIGHTLY_ACQUIRE_RPC]: [OWNER],
      [NIGHTLY_TICK_RPC]: [{ data: { healthy: true, next_poll_ms: 60_000 } }],
      [NIGHTLY_RELEASE_RPC]: [{ data: { released: false } }],
    });
    const out = await runNightlyTournamentOwner(h.deps);
    expect(out.status).toBe(500);
    expect(out.body.errors).toEqual([{ step: 'release', error: 'release_not_confirmed' }]);
  });

  it('stops immediately when fenced out by a newer owner and does not release its lease', async () => {
    const h = harness({
      [NIGHTLY_ACQUIRE_RPC]: [OWNER],
      [NIGHTLY_TICK_RPC]: [{ error: { message: 'stale_fencing_token' } }],
    });
    const out = await runNightlyTournamentOwner(h.deps);
    expect(out.status).toBe(200);
    expect(out.body.fenced).toBe(true);
    expect(h.calls.map((c) => c.fn)).toEqual([NIGHTLY_ACQUIRE_RPC, NIGHTLY_TICK_RPC]);
  });

  it('turns horses off unless both switches are exactly true', async () => {
    const h = harness({ [NIGHTLY_ACQUIRE_RPC]: [OWNER], [NIGHTLY_TICK_RPC]: [{ data: { healthy: true, next_poll_ms: 60000 } }] });
    await runNightlyTournamentOwner({ ...h.deps, env: { TRIVIA_TOURNAMENTS_ENABLED: 'true' } });
    expect(h.calls.find((c) => c.fn === NIGHTLY_TICK_RPC)?.args.p_horses_enabled).toBe(false);
  });
});

describe('bounded database waits (incident 3371896d, 2026-11-30)', () => {
  const HUNG = Symbol('hung');
  type Step = { data?: unknown; error?: { message: string; code?: string } | null; status?: number; advanceMs?: number } | typeof HUNG | Error;

  function boundedHarness(script: Record<string, Step[]>) {
    const calls: Array<{ fn: string; signal?: AbortSignal }> = [];
    let clock = 0;
    const rpc: NightlyRpc = (fn, _args, signal) => {
      calls.push({ fn, signal });
      const next = script[fn]?.shift()
        ?? (fn === NIGHTLY_RELEASE_RPC ? { data: { released: true } } : { data: { success: true } });
      if (next === HUNG) return new Promise(() => {});
      if (next instanceof Error) return Promise.reject(next);
      clock += next.advanceMs ?? 0;
      return Promise.resolve({ data: next.data ?? null, error: next.error ?? null, status: next.status });
    };
    return {
      calls,
      count: (fn: string) => calls.filter((c) => c.fn === fn).length,
      deps: {
        rpc,
        env: { TRIVIA_TOURNAMENTS_ENABLED: 'true', TRIVIA_TOURNAMENT_HORSES_ENABLED: 'true' },
        now: () => clock,
        sleep: async (ms: number) => { clock += ms; },
        // The race timer fires only when the RPC never answers; it then
        // advances the fake clock by the full wait it was given.
        callTimer: (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
          setImmediate(() => {
            if (signal.aborted) return;
            clock += ms;
            resolve();
          });
        }),
        holderId: 'workers:test:1:abc',
      },
    };
  }

  const PGRST002 = { error: { message: 'Could not query the database for the schema cache', code: 'PGRST002' }, status: 503 };

  it('a hung tick ends the request before the budget, aborts the request and is never sent again', async () => {
    const h = boundedHarness({ [NIGHTLY_ACQUIRE_RPC]: [OWNER], [NIGHTLY_TICK_RPC]: [HUNG] });
    const out = await runNightlyTournamentOwner(h.deps);
    expect(out.status).toBe(500);
    expect(out.body.errors).toEqual([{ step: 'tick', error: 'tick_timeout_outcome_unknown' }]);
    expect(h.count(NIGHTLY_TICK_RPC)).toBe(1);
    expect(h.calls.find((c) => c.fn === NIGHTLY_TICK_RPC)?.signal?.aborted).toBe(true);
    expect(h.calls.at(-1)?.fn).toBe(NIGHTLY_RELEASE_RPC);
    expect(Number(out.body.ms)).toBeLessThanOrEqual(NIGHTLY_HARD_DEADLINE_MS);
  });

  it('a hung acquire ends inside its own deadline and never ticks', async () => {
    const h = boundedHarness({ [NIGHTLY_ACQUIRE_RPC]: [HUNG] });
    const out = await runNightlyTournamentOwner(h.deps);
    expect(out.status).toBe(500);
    expect(out.body.error).toBe('lease_unavailable');
    expect(Number(out.body.ms)).toBeLessThanOrEqual(NIGHTLY_ACQUIRE_DEADLINE_MS);
    expect(h.calls.map((c) => c.fn)).toEqual([NIGHTLY_ACQUIRE_RPC]);
  });

  it('a hung release still finishes inside the hard deadline and is reported', async () => {
    const h = boundedHarness({
      [NIGHTLY_ACQUIRE_RPC]: [OWNER],
      [NIGHTLY_TICK_RPC]: [{ data: { healthy: true, next_poll_ms: 60_000 } }],
      [NIGHTLY_RELEASE_RPC]: [HUNG],
    });
    const out = await runNightlyTournamentOwner(h.deps);
    expect(out.status).toBe(500);
    expect(out.body.errors).toEqual([{ step: 'release', error: 'release_timeout' }]);
    expect(Number(out.body.ms)).toBeLessThanOrEqual(NIGHTLY_HARD_DEADLINE_MS);
  });

  it('slow ticks never push the invocation past the hard deadline, and the release keeps its turn', async () => {
    const slow = Array.from({ length: 50 }, () => ({ data: { healthy: true, next_poll_ms: 1_000 }, advanceMs: 15_000 }));
    const h = boundedHarness({ [NIGHTLY_ACQUIRE_RPC]: [{ ...OWNER, advanceMs: 15_000 }], [NIGHTLY_TICK_RPC]: slow });
    const out = await runNightlyTournamentOwner(h.deps);
    expect(out.status).toBe(200);
    expect(Number(out.body.ms)).toBeLessThanOrEqual(NIGHTLY_HARD_DEADLINE_MS);
    expect(NIGHTLY_HARD_DEADLINE_MS).toBeLessThan(90_000);
    expect(h.calls.at(-1)?.fn).toBe(NIGHTLY_RELEASE_RPC);
  });

  it('retries a pre-execution PGRST002 503 on acquire and then runs normally', async () => {
    const h = boundedHarness({
      [NIGHTLY_ACQUIRE_RPC]: [PGRST002, PGRST002, OWNER],
      [NIGHTLY_TICK_RPC]: [{ data: { healthy: true, next_poll_ms: 60_000 } }],
    });
    const out = await runNightlyTournamentOwner(h.deps);
    expect(out.status).toBe(200);
    expect(h.count(NIGHTLY_ACQUIRE_RPC)).toBe(3);
  });

  it('retries PGRST002 only within the deadline, then reports it', async () => {
    const storm = Array.from({ length: 1_000 }, () => PGRST002);
    const h = boundedHarness({ [NIGHTLY_ACQUIRE_RPC]: storm });
    const out = await runNightlyTournamentOwner(h.deps);
    expect(out.status).toBe(500);
    expect(out.body.error).toBe('lease_unavailable');
    expect(Number(out.body.ms)).toBeLessThanOrEqual(NIGHTLY_ACQUIRE_DEADLINE_MS);
    expect(h.count(NIGHTLY_ACQUIRE_RPC)).toBeGreaterThan(1);
    expect(h.count(NIGHTLY_ACQUIRE_RPC)).toBeLessThan(20);
  });

  it('retries a pre-execution PGRST002 on a tick (it never ran)', async () => {
    const h = boundedHarness({
      [NIGHTLY_ACQUIRE_RPC]: [OWNER],
      [NIGHTLY_TICK_RPC]: [PGRST002, { data: { healthy: true, next_poll_ms: 60_000 } }],
    });
    const out = await runNightlyTournamentOwner(h.deps);
    expect(out.status).toBe(200);
    expect(h.count(NIGHTLY_TICK_RPC)).toBe(2);
  });

  it.each([
    ['a statement timeout', { error: { message: 'canceling statement due to statement timeout', code: '57014' }, status: 500 }],
    ['a plain 503 with no pre-execution code', { error: { message: 'upstream unavailable' }, status: 503 }],
    ['PGRST002 with a non-503 status', { error: { message: 'schema cache', code: 'PGRST002' }, status: 500 }],
  ] as const)('never replays a tick after %s', async (_label, failure) => {
    const h = boundedHarness({ [NIGHTLY_ACQUIRE_RPC]: [OWNER], [NIGHTLY_TICK_RPC]: [failure] });
    const out = await runNightlyTournamentOwner(h.deps);
    expect(out.status).toBe(500);
    expect(h.count(NIGHTLY_TICK_RPC)).toBe(1);
  });

  it('never replays a tick whose request threw', async () => {
    const h = boundedHarness({ [NIGHTLY_ACQUIRE_RPC]: [OWNER], [NIGHTLY_TICK_RPC]: [new Error('socket hang up')] });
    const out = await runNightlyTournamentOwner(h.deps);
    expect(out.status).toBe(500);
    expect(out.body.errors).toEqual([{ step: 'tick', error: 'socket hang up' }]);
    expect(h.count(NIGHTLY_TICK_RPC)).toBe(1);
  });

  it('classifies only PGRST001/002/003 at 503 as pre-execution', () => {
    expect(isPreExecutionUnavailable({ data: null, error: { message: 'x', code: 'PGRST001' }, status: 503 })).toBe(true);
    expect(isPreExecutionUnavailable({ data: null, error: { message: 'x', code: 'PGRST003' } })).toBe(true);
    expect(isPreExecutionUnavailable({ data: null, error: { message: 'x', code: 'PGRST116' }, status: 503 })).toBe(false);
    expect(isPreExecutionUnavailable({ data: null, error: null, status: 503 })).toBe(false);
  });

  it('an aborted RPC that rejects after timeout produces zero unhandled rejections', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      let clock = 0;
      const rpc: NightlyRpc = (fn, _args, signal) => {
        if (fn === NIGHTLY_ACQUIRE_RPC) return Promise.resolve(OWNER);
        if (fn === NIGHTLY_RELEASE_RPC) return Promise.resolve({ data: { released: true }, error: null });
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
          }, { once: true });
        });
      };
      const out = await runNightlyTournamentOwner({
        rpc,
        env: { TRIVIA_TOURNAMENTS_ENABLED: 'true', TRIVIA_TOURNAMENT_HORSES_ENABLED: 'true' },
        now: () => clock,
        sleep: async (ms: number) => { clock += ms; },
        callTimer: (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
          setImmediate(() => {
            if (signal.aborted) return;
            clock += ms;
            resolve();
          });
        }),
        holderId: 'workers:test:abort:1',
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(out.status).toBe(500);
      expect(out.body.errors).toEqual([{ step: 'tick', error: 'tick_timeout_outcome_unknown' }]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('never sleeps past tickDeadlineAt into the lease-release reserve', async () => {
    const slept: number[] = [];
    const h = boundedHarness({
      [NIGHTLY_ACQUIRE_RPC]: [OWNER],
      [NIGHTLY_TICK_RPC]: [
        { data: { healthy: true, next_poll_ms: 4_000 }, advanceMs: 10_000 },
        { data: { healthy: true, next_poll_ms: 60_000 } },
      ],
    });
    const out = await runNightlyTournamentOwner({
      ...h.deps,
      budgetMs: 45_000,
      hardDeadlineMs: 25_000,
      sleep: async (ms: number) => {
        slept.push(ms);
        await h.deps.sleep(ms);
      },
    });
    expect(out.status).toBe(200);
    expect(slept).toEqual([]);
    expect(h.count(NIGHTLY_TICK_RPC)).toBe(1);
    expect(h.calls.at(-1)?.fn).toBe(NIGHTLY_RELEASE_RPC);
    expect(Number(out.body.ms)).toBeLessThanOrEqual(15_000);
  });
});
