import { afterEach, describe, it, expect, vi } from 'vitest';
import type { Context } from 'hono';
import { getSupabase } from '../lib/supabase.js';
import { resolveScanWindow } from '../lib/scanWindow.js';
import {
  DEADLINE_MS as BOT_TIMING_DEADLINE_MS,
  SCAN_PAGE_SIZE as BOT_TIMING_PAGE_SIZE,
  antiCheatBotTiming,
} from './anti-cheat-bot-timing.js';
import {
  DEADLINE_MS as CHIP_DUMP_DEADLINE_MS,
  SCAN_PAGE_SIZE as CHIP_DUMP_PAGE_SIZE,
  antiCheatChipDump,
} from './anti-cheat-chip-dump.js';

vi.mock('../lib/supabase.js', () => ({ getSupabase: vi.fn() }));
vi.mock('../lib/scanWindow.js', () => ({
  resolveScanWindow: vi.fn(),
  dedupeSinceFor: () => new Date('2026-09-12T00:00:00Z'),
  ScanWindowError: class extends Error {},
}));

interface FixtureOpts {
  total: number;
  failAtOffset?: number;
  existing?: object[];
  dedupeError?: { message: string } | null;
  pairCount?: number;
  onHandPage?: (pageIndex: number) => void;
}

function dbFixture(opts: FixtureOpts) {
  const {
    total,
    failAtOffset = -1,
    existing = [],
    dedupeError = null,
    pairCount = 1,
    onHandPage,
  } = opts;
  const calls: Array<[string, ...unknown[]]> = [];
  const flags: object[] = [];
  const insertBatches: object[][] = [];
  let dedupeSelectCount = 0;
  let served = 0;
  let handPageIdx = 0;

  const from = (table: string) => {
    const query: Record<string, unknown> = {};
    let requestedLimit = 1000;
    for (const method of ['select', 'eq', 'in', 'gte', 'lt', 'lte', 'not', 'or', 'order']) {
      query[method] = (...args: unknown[]) => {
        calls.push([table + '.' + method, ...args]);
        return query;
      };
    }
    query.limit = (n: number) => {
      calls.push([table + '.limit', n]);
      requestedLimit = n;
      return query;
    };
    query.range = async () => {
      throw new Error('hand_history scans must use keyset pagination, never OFFSET .range()');
    };
    query.then = (resolve: (value: unknown) => unknown) => {
      if (table === 'hand_history') {
        const start = served;
        if (start === failAtOffset) {
          return Promise.resolve(resolve({ data: null, error: { message: 'incomplete page' } }));
        }
        onHandPage?.(handPageIdx++);
        const count = Math.max(0, Math.min(total - start, requestedLimit));
        served += count;
        const data = Array.from({ length: count }, (_, n) => {
          const idx = start + n;
          const p = idx % pairCount;
          const giver = pairCount === 1 ? 'giver' : `giver-${p}`;
          const receiver = pairCount === 1 ? 'receiver' : `receiver-${p}`;
          // Distinct descending timestamps + ids so keyset cursor advances strictly.
          const ts = new Date(Date.parse('2026-09-12T23:59:59.000Z') - idx * 1000).toISOString();
          return {
            id: `hand-${String(total - idx).padStart(6, '0')}`,
            created_at: ts,
            pot_size: 200,
            actions: [{ id: giver, ts: 100 }, { id: giver, ts: 200 }],
            players: [{ id: giver, chips_invested: 200 }, { id: receiver, chips_invested: 200 }],
            winners: [{ id: receiver }],
          };
        });
        return Promise.resolve(resolve({ data, error: null }));
      }
      if (table === 'anti_cheat_flags') {
        dedupeSelectCount += 1;
        if (dedupeError) {
          return Promise.resolve(resolve({ data: null, error: dedupeError }));
        }
        return Promise.resolve(resolve({ data: existing, error: null }));
      }
      return Promise.resolve(resolve({ data: existing, error: null }));
    };
    query.insert = async (payload: object | object[]) => {
      const batch = Array.isArray(payload) ? payload : [payload];
      insertBatches.push(batch);
      flags.push(...batch);
      return { error: null };
    };
    return query;
  };
  vi.mocked(getSupabase).mockReturnValue({ from } as unknown as ReturnType<typeof getSupabase>);
  return {
    calls,
    flags,
    insertBatches,
    get dedupeSelectCount() {
      return dedupeSelectCount;
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each([
  ['bot timing', antiCheatBotTiming, 1, BOT_TIMING_PAGE_SIZE, BOT_TIMING_DEADLINE_MS],
  ['chip dump', antiCheatChipDump, 2, CHIP_DUMP_PAGE_SIZE, CHIP_DUMP_DEADLINE_MS],
] as const)('%s streaming keyset route', (_name, handler, flagCount, expectedPageSize, expectedDeadlineMs) => {
  function context(dryRun = false) {
    vi.mocked(resolveScanWindow).mockResolvedValue({
      start: new Date('2026-09-12T00:00:00Z'),
      end: new Date('2026-09-13T00:00:00Z'),
      dryRun,
      overridden: true,
    });
    const json = vi.fn((body, status) => ({ body, status }));
    return { json } as unknown as Context;
  }

  it('uses 500-row descending (created_at, id) keyset pagination, batched dedupe/insert, and preserves response contract', async () => {
    expect(expectedPageSize).toBe(500);
    expect(expectedDeadlineMs).toBe(90_000);
    const db = dbFixture({ total: 1004 });
    const c = context();
    await handler(c);

    expect(db.flags).toHaveLength(flagCount);
    expect(db.insertBatches).toHaveLength(1);
    expect(db.dedupeSelectCount).toBe(1);
    expect(db.calls).toContainEqual(['hand_history.limit', 500]);
    expect(db.calls).toContainEqual(['hand_history.gte', 'created_at', '2026-09-12T00:00:00.000Z']);
    expect(db.calls).toContainEqual(['hand_history.lt', 'created_at', '2026-09-13T00:00:00.000Z']);
    expect(db.calls).toContainEqual(['hand_history.order', 'created_at', { ascending: false }]);
    expect(db.calls).toContainEqual(['hand_history.order', 'id', { ascending: false }]);
    // Second page (after first 500 rows) must pass plain .lte('created_at', cursor) + strict .or() tiebreaker.
    const page2CursorTs = new Date(Date.parse('2026-09-12T23:59:59.000Z') - 499 * 1000).toISOString();
    const page2CursorId = 'hand-000505';
    expect(db.calls).toContainEqual(['hand_history.lte', 'created_at', page2CursorTs]);
    expect(db.calls).toContainEqual([
      'hand_history.or',
      `created_at.lt.${page2CursorTs},and(created_at.eq.${page2CursorTs},id.lt.${page2CursorId})`,
    ]);
    // Third page (after 1,000 rows) advances cursor cleanly to final 4 rows.
    const page3CursorTs = new Date(Date.parse('2026-09-12T23:59:59.000Z') - 999 * 1000).toISOString();
    const page3CursorId = 'hand-000005';
    expect(db.calls).toContainEqual(['hand_history.lte', 'created_at', page3CursorTs]);
    expect(db.calls).toContainEqual([
      'hand_history.or',
      `created_at.lt.${page3CursorTs},and(created_at.eq.${page3CursorTs},id.lt.${page3CursorId})`,
    ]);
    // Batched dedupe uses .in('player_id', ...) rather than N+1 .eq('player_id', ...).
    expect(db.calls.some(([method, col]) => method === 'anti_cheat_flags.in' && col === 'player_id')).toBe(true);
    expect(db.calls.some(([method, col]) => method === 'anti_cheat_flags.eq' && col === 'player_id')).toBe(false);

    expect(c.json).toHaveBeenCalledWith(
      expect.objectContaining({
        ok: true,
        hands_scanned: 1004,
        hands_truncated: false,
        hit_budget: false,
        deadline_hit: false,
        page_size: 500,
        pages: 3,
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
    // 3 pairs × 250 hands = 750 hands (each pair >= 30 hands & each giver >= 200 actions)
    const db = dbFixture({ total: 750, pairCount: 3 });
    const c = context();
    await handler(c);

    expect(db.dedupeSelectCount).toBe(1);
    expect(db.insertBatches).toHaveLength(1);
    expect(db.flags).toHaveLength(flagCount * 3);
    expect(db.insertBatches[0]).toHaveLength(flagCount * 3);
    expect(c.json).toHaveBeenCalledWith(
      expect.objectContaining({ ok: true, flags_written: flagCount * 3, flags_skipped_existing: 0 }),
    );
  });

  it('does not emit partial flags after a later page fails', async () => {
    const db = dbFixture({ total: 1500, failAtOffset: 1000 });
    const c = context();
    await handler(c);
    expect(db.flags).toEqual([]);
    expect(c.json).toHaveBeenCalledWith(
      expect.objectContaining({ ok: false, errors: ['hand_history scan: incomplete page'] }),
      500,
    );
  });

  it('preserves dry-run: full scan and computed counts without writes', async () => {
    const db = dbFixture({ total: 1004 });
    const c = context(true);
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
    const db = dbFixture({ total: 1004, existing });
    const c = context();
    await handler(c);
    expect(db.flags).toEqual([]);
    expect(db.dedupeSelectCount).toBe(1);
    expect(db.insertBatches).toHaveLength(0);
    expect(c.json).toHaveBeenCalledWith(
      expect.objectContaining({ flags_written: 0, flags_skipped_existing: flagCount }),
    );
  });

  it('fails closed on batched dedupe error without blindly inserting un-deduped flags', async () => {
    const db = dbFixture({ total: 1004, dedupeError: { message: 'dedupe timeout' } });
    const c = context();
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

  it('stops cleanly and returns a bounded summary with deadline_hit when DEADLINE_MS elapses', async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const db = dbFixture({
      total: 3_000,
      onHandPage: (pageIdx) => {
        // After page 1 finishes, simulate the wall clock crossing the 90s handler deadline.
        if (pageIdx === 0) now += expectedDeadlineMs + 1;
      },
    });
    const c = context();
    await handler(c);

    expect(db.dedupeSelectCount).toBe(0);
    expect(db.flags).toEqual([]);
    expect(c.json).toHaveBeenCalledWith(
      expect.objectContaining({
        ok: true,
        hands_scanned: 500,
        hands_truncated: true,
        hit_budget: true,
        deadline_hit: true,
        page_size: 500,
        pages: 1,
        flags_written: 0,
      }),
    );
  });
});

describe('chip-dump multi-target counterparty dedupe in batched mode', () => {
  it('skips only the already-flagged (player, counterparty) pair and bulk-inserts the new pair', async () => {
    // 2 pairs (giver-0->receiver-0 and giver-1->receiver-1), 100 hands total (50 each).
    // Pre-seed open flags ONLY for pair 0.
    const existing = [
      { id: 'f1', player_id: 'giver-0', reason: JSON.stringify({ counterparty_user_id: 'receiver-0' }) },
      { id: 'f2', player_id: 'receiver-0', reason: JSON.stringify({ counterparty_user_id: 'giver-0' }) },
    ];
    const db = dbFixture({ total: 100, pairCount: 2, existing });
    vi.mocked(resolveScanWindow).mockResolvedValue({
      start: new Date('2026-09-12T00:00:00Z'),
      end: new Date('2026-09-13T00:00:00Z'),
      dryRun: false,
      overridden: true,
    });
    const json = vi.fn((body, status) => ({ body, status }));
    await antiCheatChipDump({ json } as unknown as Context);

    expect(db.dedupeSelectCount).toBe(1);
    expect(db.insertBatches).toHaveLength(1);
    expect(db.flags).toHaveLength(2);
    expect(db.flags.map((f) => (f as { player_id: string }).player_id).sort()).toEqual([
      'giver-1',
      'receiver-1',
    ]);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ ok: true, flags_written: 2, flags_skipped_existing: 2 }),
    );
  });
});
