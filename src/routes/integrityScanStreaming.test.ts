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
  rpcName: 'detect_chip_dump_v1' | 'detect_bot_timing_v1';
  rpcRows?: object[];
  rpcError?: { message: string } | null;
  existing?: object[];
  dedupeError?: { message: string } | null;
  insertError?: { message: string } | null;
  onRpcCall?: () => void;
}

function rpcDbFixture(opts: RpcFixtureOpts) {
  const {
    rpcName,
    rpcRows = [],
    rpcError = null,
    existing = [],
    dedupeError = null,
    insertError = null,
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
      if (insertError) return { error: insertError };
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
    'detect_bot_timing_v1' as const,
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
    'detect_chip_dump_v1' as const,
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

    it('fails closed with HTTP 503 on batched dedupe error without blindly inserting un-deduped flags', async () => {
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
        503,
      );
    });

    it('returns HTTP 503 when bulk flag INSERT fails', async () => {
      const db = rpcDbFixture({
        rpcName,
        rpcRows: singleRowFactory(),
        insertError: { message: 'insert rejected' },
      });
      const c = makeContext();
      await handler(c);

      expect(db.flags).toEqual([]);
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          ok: false,
          flags_written: 0,
          errors: [expect.stringContaining('insert rejected')],
        }),
        503,
      );
    });

    it('returns HTTP 503 and skips writes with deadline_hit when DEADLINE_MS elapses with pending candidates', async () => {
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
          ok: false,
          hands_scanned: 1004,
          deadline_hit: true,
          flags_written: 0,
        }),
        503,
      );
    });

    it('returns HTTP 200 when DEADLINE_MS elapses on a clean 0-candidate scan', async () => {
      let now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      const db = rpcDbFixture({
        rpcName,
        rpcRows: [],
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
      rpcName: 'detect_chip_dump_v1',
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

  it('supports zero-finding metadata sentinel rows from upgraded SQL RPCs without scoring null pairs or users', async () => {
    const chipDb = rpcDbFixture({
      rpcName: 'detect_chip_dump_v1',
      rpcRows: [
        {
          giver: null,
          receiver: null,
          giver_id: null,
          receiver_id: null,
          hands_together: null,
          giver_losses_to_receiver: null,
          net_transfer: null,
          giver_total_hands: null,
          giver_total_wins: null,
          hands_scanned: 48_320,
          hands_truncated: true,
        },
      ],
    });
    const cChip = makeContext();
    await antiCheatChipDump(cChip);

    expect(chipDb.flags).toEqual([]);
    expect(chipDb.dedupeSelectCount).toBe(0);
    expect(cChip.json).toHaveBeenCalledWith(
      expect.objectContaining({
        ok: true,
        hands_scanned: 48_320,
        hands_truncated: true,
        pairs_scanned: 0,
        flags_written: 0,
      }),
    );

    const botDb = rpcDbFixture({
      rpcName: 'detect_bot_timing_v1',
      rpcRows: [
        {
          user_id: null,
          sample_count: null,
          mean_ms: null,
          std_ms: null,
          hands_scanned: 19_500,
          hands_truncated: true,
          users_scanned: 412,
        },
      ],
    });
    const cBot = makeContext();
    await antiCheatBotTiming(cBot);

    expect(botDb.flags).toEqual([]);
    expect(botDb.dedupeSelectCount).toBe(0);
    expect(cBot.json).toHaveBeenCalledWith(
      expect.objectContaining({
        ok: true,
        hands_scanned: 19_500,
        hands_truncated: true,
        users_scanned: 412,
        flags_written: 0,
      }),
    );
  });

  it('clamps giverWinRateExcludingPair to <= 1.0 and subtracts giver_wins_vs_receiver when provided', async () => {
    const db = rpcDbFixture({
      rpcName: 'detect_chip_dump_v1',
      rpcRows: [
        // Legacy payload where giver_total_wins > handsExcludingPair would previously exceed 1.0
        {
          giver: 'giver-clamped',
          receiver: 'receiver-clamped',
          hands_together: 50,
          giver_losses_to_receiver: 45,
          net_transfer: 12_000,
          giver_total_hands: 70, // handsExcludingPair = 20
          giver_total_wins: 25,  // 25 / 20 = 1.25 -> must clamp to 1.0
          hands_scanned: 500,
        },
        // Upgraded payload providing giver_wins_vs_receiver explicitly
        {
          giver_id: 'giver-exact',
          receiver_id: 'receiver-exact',
          hands_together: 50,
          giver_losses_to_receiver: 45,
          giver_wins_vs_receiver: 5,
          net_transfer: 12_000,
          giver_total_hands: 150, // handsExcludingPair = 100
          giver_total_wins: 45,   // (45 - 5) / 100 = 0.40 -> high (not critical!)
          hands_scanned: 500,
        },
      ],
    });
    const c = makeContext();
    await antiCheatChipDump(c);

    expect(db.flags).toHaveLength(4);
    const clampedFlag = db.flags.find(
      (f) => (f as { player_id: string }).player_id === 'giver-clamped',
    ) as { severity: string; reason: string };
    expect(clampedFlag.severity).toBe('critical');
    expect(JSON.parse(clampedFlag.reason).giver_win_rate_excluding_pair).toBe(1);

    const exactFlag = db.flags.find(
      (f) => (f as { player_id: string }).player_id === 'giver-exact',
    ) as { severity: string; reason: string };
    expect(exactFlag.severity).toBe('high');
    expect(JSON.parse(exactFlag.reason).giver_win_rate_excluding_pair).toBe(0.4);
  });
});
