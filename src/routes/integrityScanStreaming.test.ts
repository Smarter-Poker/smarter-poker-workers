import { afterEach, describe, it, expect, vi } from 'vitest';
import type { Context } from 'hono';
import { getSupabase, getSupabaseWithTimeout } from '../lib/supabase.js';
import { resolveScanWindow } from '../lib/scanWindow.js';
import {
  DEADLINE_MS as BOT_TIMING_DEADLINE_MS,
  MAX_SCAN_HANDS as BOT_TIMING_MAX_HANDS,
  RPC_DEADLINE_MS as BOT_TIMING_RPC_DEADLINE_MS,
  antiCheatBotTiming,
} from './anti-cheat-bot-timing.js';
import {
  DEADLINE_MS as CHIP_DUMP_DEADLINE_MS,
  MAX_SCAN_HANDS as CHIP_DUMP_MAX_HANDS,
  RPC_DEADLINE_MS as CHIP_DUMP_RPC_DEADLINE_MS,
  antiCheatChipDump,
} from './anti-cheat-chip-dump.js';

vi.mock('../lib/supabase.js', () => ({
  getSupabase: vi.fn(),
  getSupabaseWithTimeout: vi.fn(),
}));
vi.mock('../lib/scanWindow.js', () => ({
  resolveScanWindow: vi.fn(),
  dedupeSinceFor: () => new Date('2026-09-12T00:00:00Z'),
  ScanWindowError: class extends Error {},
}));

interface RpcFixtureOpts {
  rpcName: 'detect_chip_dump_v2' | 'detect_bot_timing_v2';
  rpcRows?: object[];
  /** The whole v2 receipt object, when a test is about the receipt. */
  rpcRun?: object | null;
  rpcError?: { message: string } | null;
  existing?: object[];
  dedupeError?: { message: string } | null;
  onRpcCall?: () => void;
}

function rpcDbFixture(opts: RpcFixtureOpts) {
  const {
    rpcName,
    rpcRows = [],
    rpcRun,
    rpcError = null,
    existing = [],
    dedupeError = null,
    onRpcCall,
  } = opts;
  const calls: Array<[string, ...unknown[]]> = [];
  const flags: object[] = [];
  const insertBatches: object[][] = [];
  let dedupeSelectCount = 0;

  const rpc = (name: string, params: Record<string, unknown>) => {
    calls.push(['rpc', name, params]);
    onRpcCall?.();
    if (name !== rpcName) {
      return Promise.resolve({ data: null, error: { message: `unexpected rpc ${name}` } });
    }
    if (rpcError) {
      return Promise.resolve({ data: null, error: rpcError });
    }
    if (name === 'detect_bot_timing_v2') {
      const hands = (rpcRows[0] as { hands_scanned?: number } | undefined)?.hands_scanned ?? 0;
      return Promise.resolve({
        data: rpcRun ?? {
          hands_scanned: hands,
          playable_hands: hands,
          decisions_sampled: hands * 4,
          users_evaluated: rpcRows.length,
          truncated: false,
          suspects: rpcRows,
        },
        error: null,
      });
    }
    if (name === 'detect_chip_dump_v2') {
      const hands = (rpcRows[0] as { hands_scanned?: number } | undefined)?.hands_scanned ?? 0;
      return Promise.resolve({
        data: rpcRun ?? {
          hands_scanned: hands,
          chips_invested: hands * 10,
          catching_up: false,
          window_fully_covered: true,
          pairs: rpcRows,
        },
        error: null,
      });
    }
    return Promise.resolve({ data: rpcRows, error: null });
  };

  const from = (table: string) => {
    if (table === 'hand_history') {
      throw new Error('chip-dump and bot-timing must use Postgres SQL RPCs, never PostgREST hand_history scans');
    }
    const query: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'in', 'gte', 'lt', 'lte', 'not', 'or', 'order']) {
      query[method] = (...args: unknown[]) => {
        calls.push([table + '.' + method, ...args]);
        return query;
      };
    }
    query.then = (resolve: (value: unknown) => unknown) => {
      if (table === 'anti_cheat_flags') {
        dedupeSelectCount += 1;
        if (dedupeError) {
          return Promise.resolve(resolve({ data: null, error: dedupeError }));
        }
        return Promise.resolve(resolve({ data: existing, error: null }));
      }
      return Promise.resolve(resolve({ data: [], error: null }));
    };
    query.insert = async (payload: object | object[]) => {
      const batch = Array.isArray(payload) ? payload : [payload];
      insertBatches.push(batch);
      flags.push(...batch);
      return { error: null };
    };
    return query;
  };

  const client = { rpc, from } as unknown as ReturnType<typeof getSupabase>;
  vi.mocked(getSupabase).mockReturnValue(client);
  vi.mocked(getSupabaseWithTimeout).mockReturnValue(client);
  return {
    calls,
    flags,
    insertBatches,
    get dedupeSelectCount() {
      return dedupeSelectCount;
    },
  };
}

function makeContext(dryRun = false) {
  vi.mocked(resolveScanWindow).mockResolvedValue({
    start: new Date('2026-09-12T00:00:00Z'),
    end: new Date('2026-09-13T00:00:00Z'),
    dryRun,
    overridden: true,
  });
  const json = vi.fn((body, status) => ({ body, status }));
  return { json } as unknown as Context;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each([
  [
    'bot timing',
    antiCheatBotTiming,
    'detect_bot_timing_v2' as const,
    1,
    BOT_TIMING_MAX_HANDS,
    BOT_TIMING_DEADLINE_MS,
    () => [
      {
        user_id: 'giver',
        sample_count: 1004,
        mean_ms: '100.00',
        std_ms: '0.00',
        hands_scanned: 1004,
      },
    ],
    () => [
      { user_id: 'giver-0', sample_count: 250, mean_ms: 120, std_ms: 20, hands_scanned: 750 },
      { user_id: 'giver-1', sample_count: 550, mean_ms: 120, std_ms: 80, hands_scanned: 750 },
      { user_id: 'giver-2', sample_count: 1050, mean_ms: 120, std_ms: 40, hands_scanned: 750 },
    ],
  ],
  [
    'chip dump',
    antiCheatChipDump,
    'detect_chip_dump_v2' as const,
    2,
    CHIP_DUMP_MAX_HANDS,
    CHIP_DUMP_DEADLINE_MS,
    () => [
      {
        giver: 'giver',
        receiver: 'receiver',
        hands_together: 1004,
        giver_losses_to_receiver: 1004,
        net_transfer: '200800',
        giver_total_hands: 1004,
        giver_total_wins: 0,
        hands_scanned: 1004,
      },
    ],
    () => [
      {
        giver: 'giver-0',
        receiver: 'receiver-0',
        hands_together: 50,
        giver_losses_to_receiver: 50,
        net_transfer: 10000,
        giver_total_hands: 50,
        giver_total_wins: 0,
        hands_scanned: 750,
      },
      {
        giver: 'giver-1',
        receiver: 'receiver-1',
        hands_together: 50,
        giver_losses_to_receiver: 50,
        net_transfer: 10000,
        giver_total_hands: 100,
        giver_total_wins: 30,
        hands_scanned: 750,
      },
      {
        giver: 'giver-2',
        receiver: 'receiver-2',
        hands_together: 50,
        giver_losses_to_receiver: 50,
        net_transfer: 10000,
        giver_total_hands: 100,
        giver_total_wins: 5,
        hands_scanned: 750,
      },
    ],
  ],
] as const)(
  '%s SQL-RPC route',
  (_name, handler, rpcName, flagCount, expectedMaxHands, expectedDeadlineMs, singleRowFactory, multiRowFactory) => {
    it('calls its Postgres RPC once via getSupabaseWithTimeout(>30s), batches dedupe/insert, and preserves response contract', async () => {
      expect(expectedDeadlineMs).toBe(90_000);
      expect(CHIP_DUMP_RPC_DEADLINE_MS).toBeGreaterThan(30_000);
      expect(BOT_TIMING_RPC_DEADLINE_MS).toBeGreaterThan(30_000);
      const db = rpcDbFixture({ rpcName, rpcRows: singleRowFactory() });
      const c = makeContext();
      await handler(c);

      expect(getSupabaseWithTimeout).toHaveBeenCalledWith(35_000);

      expect(db.calls).toContainEqual([
        'rpc',
        rpcName,
        {
          p_since: '2026-09-12T00:00:00.000Z',
          p_until: '2026-09-13T00:00:00.000Z',
          p_max_hands: expectedMaxHands,
        },
      ]);
      expect(db.flags).toHaveLength(flagCount);
      expect(db.insertBatches).toHaveLength(1);
      expect(db.dedupeSelectCount).toBe(1);
      expect(db.calls.some(([method, col]) => method === 'anti_cheat_flags.in' && col === 'player_id')).toBe(true);
      expect(db.calls.some(([method, col]) => method === 'anti_cheat_flags.eq' && col === 'player_id')).toBe(false);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          ok: true,
          detector_rpc: rpcName,
          hands_scanned: 1004,
          hands_truncated: false,
          deadline_hit: false,
          flags_written: flagCount,
          dry_run: false,
        }),
      );
      for (const flag of db.flags) {
        expect(flag).toMatchObject({ status: 'open', severity: _name === 'bot timing' ? 'critical' : 'high' });
        const reason = JSON.parse((flag as { reason: string }).reason);
        if (_name === 'bot timing') {
          expect(reason).toMatchObject({ actions_sampled: 1004, mean_delta_ms: 100, std_delta_ms: 0 });
        } else {
          expect(reason).toMatchObject({
            hands_together: 1004,
            net_chips_transferred: 200800,
            giver_win_rate_excluding_pair: 0,
          });
        }
      }
    });

    it('batches dedupe SELECT and bulk INSERT across multiple flagged players/pairs in one round-trip each', async () => {
      const db = rpcDbFixture({ rpcName, rpcRows: multiRowFactory() });
      const c = makeContext();
      await handler(c);

      expect(db.dedupeSelectCount).toBe(1);
      expect(db.insertBatches).toHaveLength(1);
      expect(db.flags).toHaveLength(flagCount * 3);
      expect(db.insertBatches[0]).toHaveLength(flagCount * 3);
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({ ok: true, flags_written: flagCount * 3, flags_skipped_existing: 0 }),
      );
    });

    it('fails closed with HTTP 500 and writes zero flags when the RPC errors', async () => {
      const db = rpcDbFixture({ rpcName, rpcError: { message: 'statement timeout' } });
      const c = makeContext();
      await handler(c);

      expect(db.flags).toEqual([]);
      expect(db.dedupeSelectCount).toBe(0);
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({ ok: false, errors: [`${rpcName}: statement timeout`] }),
        500,
      );
    });

    it('preserves dry-run: computes flags without inserting rows', async () => {
      const db = rpcDbFixture({ rpcName, rpcRows: singleRowFactory() });
      const c = makeContext(true);
      await handler(c);

      expect(db.flags).toEqual([]);
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({ hands_scanned: 1004, flags_written: flagCount, dry_run: true }),
      );
    });

    it('preserves open-flag deduplication for each existing player/counterparty', async () => {
      const existing = [
        { id: 'flag1', player_id: 'giver', reason: JSON.stringify({ counterparty_user_id: 'receiver' }) },
        { id: 'flag2', player_id: 'receiver', reason: JSON.stringify({ counterparty_user_id: 'giver' }) },
      ];
      const db = rpcDbFixture({ rpcName, rpcRows: singleRowFactory(), existing });
      const c = makeContext();
      await handler(c);

      expect(db.flags).toEqual([]);
      expect(db.dedupeSelectCount).toBe(1);
      expect(db.insertBatches).toHaveLength(0);
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({ flags_written: 0, flags_skipped_existing: flagCount }),
      );
    });

    it('fails closed on batched dedupe error without blindly inserting un-deduped flags', async () => {
      const db = rpcDbFixture({
        rpcName,
        rpcRows: singleRowFactory(),
        dedupeError: { message: 'dedupe timeout' },
      });
      const c = makeContext();
      await handler(c);

      expect(db.flags).toEqual([]);
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          ok: false,
          flags_written: 0,
          errors: ['dedupe batch: dedupe timeout'],
        }),
      );
    });

    it('stops cleanly and skips writes with deadline_hit when DEADLINE_MS elapses during RPC', async () => {
      let now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      const db = rpcDbFixture({
        rpcName,
        rpcRows: singleRowFactory(),
        onRpcCall: () => {
          now += expectedDeadlineMs + 1;
        },
      });
      const c = makeContext();
      await handler(c);

      expect(db.dedupeSelectCount).toBe(0);
      expect(db.flags).toEqual([]);
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          ok: true,
          hands_scanned: 1004,
          deadline_hit: true,
          flags_written: 0,
        }),
      );
    });
  },
);

describe('chip-dump multi-target counterparty dedupe and targeted critical tier', () => {
  it('skips only the already-flagged (player, counterparty) pair and escalates targeted >=50% giver win rate to critical', async () => {
    const existing = [
      { id: 'f1', player_id: 'giver-0', reason: JSON.stringify({ counterparty_user_id: 'receiver-0' }) },
      { id: 'f2', player_id: 'receiver-0', reason: JSON.stringify({ counterparty_user_id: 'giver-0' }) },
    ];
    const db = rpcDbFixture({
      rpcName: 'detect_chip_dump_v2',
      rpcRows: [
        {
          giver: 'giver-0',
          receiver: 'receiver-0',
          hands_together: 50,
          giver_losses_to_receiver: 50,
          net_transfer: 10000,
          giver_total_hands: 50,
          giver_total_wins: 0,
          hands_scanned: 200,
        },
        {
          giver: 'giver-1',
          receiver: 'receiver-1',
          hands_together: 50,
          giver_losses_to_receiver: 50,
          net_transfer: 10000,
          giver_total_hands: 150,
          giver_total_wins: 60, // 60 / (150 - 50) = 0.60 >= 0.5 -> critical
          hands_scanned: 200,
        },
      ],
      existing,
    });
    const c = makeContext();
    await antiCheatChipDump(c);

    expect(db.dedupeSelectCount).toBe(1);
    expect(db.insertBatches).toHaveLength(1);
    expect(db.flags).toHaveLength(2);
    expect(db.flags.map((f) => (f as { player_id: string }).player_id).sort()).toEqual([
      'giver-1',
      'receiver-1',
    ]);
    for (const f of db.flags) {
      expect(f).toMatchObject({ severity: 'critical' });
    }
    expect(c.json).toHaveBeenCalledWith(
      expect.objectContaining({ ok: true, flags_written: 2, flags_skipped_existing: 2 }),
    );
  });
});

describe('chip-dump says what it read and files only what a person can review', () => {
  const pair = {
    giver: 'giver',
    receiver: 'receiver',
    hands_together: 40,
    giver_losses_to_receiver: 36,
    receiver_losses_to_giver: 4,
    net_transfer: 260.5,
    net_transfer_bb: 130.3,
    giver_total_hands: 100,
    giver_total_wins: 34,
  };
  const run = {
    hands_scanned: 500,
    hands_reconciled: 500,
    chips_invested: 9000,
    catching_up: false,
    window_fully_covered: true,
    pairs_compared: 812,
    pairs: [] as object[],
  };
  const go = async (rpcRun: object | null) => {
    const db = rpcDbFixture({ rpcName: 'detect_chip_dump_v2', rpcRun });
    const c = makeContext();
    await antiCheatChipDump(c);
    const [body, status] = vi.mocked(c.json).mock.calls[0] as unknown as [Record<string, unknown>, number?];
    return { db, body, status };
  };

  it('reports the scanned hands when no pair is over the bar', async () => {
    const { body, status } = await go(run);
    expect(status).toBeUndefined();
    expect(body).toMatchObject({ ok: true, hands_scanned: 500, pairs_scanned: 812, flags_written: 0 });
  });

  it.each([
    ['no receipt at all', {}],
    ['the old row shape', []],
    ['hands with no chips in them', { ...run, chips_invested: 0 }],
  ])('fails loudly on %s', async (_name, rpcRun) => {
    const { body, status } = await go(rpcRun);
    expect(status).toBe(500);
    expect(body.ok).toBe(false);
  });

  it('a past window the rollup does not hold is not reported clean', async () => {
    const { body } = await go({ ...run, window_fully_covered: false });
    expect(body.ok).toBe(false);
  });

  it('files an open collusion row for each side, never chip_dump, at 100 big blinds net', async () => {
    const { db } = await go({ ...run, pairs: [pair] });
    expect(db.flags).toHaveLength(2);
    for (const f of db.flags) {
      // 30 of the giver's 34 wins came from the 60 hands away from this pair.
      expect(f).toMatchObject({ flag_type: 'collusion', status: 'open', severity: 'critical' });
    }
  });

  it('files nothing under the bar: too few pots, pots going both ways, or small change', async () => {
    const { db } = await go({
      ...run,
      pairs: [
        { ...pair, hands_together: 29, giver_losses_to_receiver: 29 },
        { ...pair, giver_losses_to_receiver: 31, receiver_losses_to_giver: 9 },
        { ...pair, net_transfer: 190, net_transfer_bb: 95 },
      ],
    });
    expect(db.flags).toEqual([]);
  });

  it('bounds per-RPC p_max_hands <= 2500 (so 10s Postgres statement_timeout never cancels catch-up) and loops across catching_up passes', async () => {
    expect(CHIP_DUMP_MAX_HANDS).toBeLessThanOrEqual(2_500);
    const steps = [
      {
        ...run,
        hands_scanned: 2_000,
        hands_reconciled: 1_998,
        chips_invested: 42_000,
        scanned_from: '2026-12-18T16:42:46Z',
        scanned_through: '2026-12-18T19:10:00Z',
        catching_up: true,
        window_fully_covered: false,
        pairs: [],
      },
      {
        ...run,
        hands_scanned: 2_000,
        hands_reconciled: 2_000,
        chips_invested: 48_000,
        scanned_from: '2026-12-18T19:10:00Z',
        scanned_through: '2026-12-18T22:00:00Z',
        catching_up: true,
        window_fully_covered: false,
        pairs: [],
      },
      {
        ...run,
        hands_scanned: 1_216,
        hands_reconciled: 1_216,
        chips_invested: 31_500,
        scanned_from: '2026-12-18T22:00:00Z',
        scanned_through: '2026-12-19T04:58:00Z',
        catching_up: false,
        window_fully_covered: true,
        pairs: [pair],
      },
    ];
    let idx = 0;
    const client = {
      rpc: vi.fn(async (_name: string, params: Record<string, unknown>) => {
        expect(params.p_max_hands).toBe(CHIP_DUMP_MAX_HANDS);
        const data = steps[idx];
        idx += 1;
        return { data, error: null };
      }),
      from: (table: string) => {
        const q: Record<string, unknown> = {};
        for (const m of ['select', 'eq', 'in', 'gte', 'lt', 'lte', 'not', 'or', 'order']) {
          q[m] = () => q;
        }
        q.then = (resolve: (v: unknown) => unknown) => Promise.resolve(resolve({ data: [], error: null }));
        q.insert = async () => ({ error: null });
        if (table === 'hand_history') throw new Error('forbidden');
        return q;
      },
    } as unknown as ReturnType<typeof getSupabase>;
    vi.mocked(getSupabase).mockReturnValue(client);
    vi.mocked(getSupabaseWithTimeout).mockReturnValue(client);

    const c = makeContext();
    await antiCheatChipDump(c);
    const [body, status] = vi.mocked(c.json).mock.calls[0] as unknown as [Record<string, unknown>, number?];
    expect(status).toBeUndefined();
    expect(idx).toBe(3);
    expect(body).toMatchObject({
      ok: true,
      hands_scanned: 5_216,
      hands_reconciled: 5_214,
      chips_invested: 121_500,
      scanned_from: '2026-12-18T16:42:46Z',
      scanned_through: '2026-12-19T04:58:00Z',
      passes_completed: 3,
      hands_truncated: false,
      flags_written: 2,
    });
  });
});

describe('bot-timing verifies its scan receipt and fails loudly on a blind scan', () => {
  const baseRun = {
    hands_scanned: 1200,
    playable_hands: 1180,
    decisions_sampled: 8400,
    users_evaluated: 42,
    truncated: false,
    suspects: [] as object[],
  };
  const go = async (rpcRun: object | null) => {
    const db = rpcDbFixture({ rpcName: 'detect_bot_timing_v2', rpcRun });
    const c = makeContext();
    await antiCheatBotTiming(c);
    const [body, status] = vi.mocked(c.json).mock.calls[0] as unknown as [
      Record<string, unknown>,
      number?,
    ];
    return { db, body, status };
  };

  it('reports hands_scanned, decisions_sampled, and users_scanned when zero bots are flagged', async () => {
    expect(BOT_TIMING_MAX_HANDS).toBeLessThanOrEqual(5_000);
    const { body, status } = await go(baseRun);
    expect(status).toBeUndefined();
    expect(body).toMatchObject({
      ok: true,
      hands_scanned: 1200,
      decisions_sampled: 8400,
      users_scanned: 42,
      flags_written: 0,
    });
  });

  it.each([
    ['missing receipt object', {}],
    ['legacy bare array row shape', []],
    ['playable hands with zero sampled turn decisions', { ...baseRun, decisions_sampled: 0 }],
  ])('fails loudly with HTTP 500 on %s', async (_label, rpcRun) => {
    const { body, status } = await go(rpcRun);
    expect(status).toBe(500);
    expect(body.ok).toBe(false);
  });

  it('flags medium/high/critical robotic variance tiers and ignores <200 samples or >=150ms stddev', async () => {
    const { db, body } = await go({
      ...baseRun,
      suspects: [
        { user_id: 'bot-med', sample_count: 240, mean_ms: 240, std_ms: 120 },
        { user_id: 'bot-high', sample_count: 600, mean_ms: 240, std_ms: 85 },
        { user_id: 'bot-crit', sample_count: 1100, mean_ms: 240, std_ms: 12 },
        { user_id: 'short-sample', sample_count: 199, mean_ms: 240, std_ms: 10 },
        { user_id: 'human-variance', sample_count: 900, mean_ms: 2800, std_ms: 150 },
      ],
    });
    expect(body.ok).toBe(true);
    expect(db.flags.map((f) => [(f as { player_id: string }).player_id, (f as { severity: string }).severity])).toEqual([
      ['bot-med', 'medium'],
      ['bot-high', 'high'],
      ['bot-crit', 'critical'],
    ]);
  });
});
