import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'hono';

const state = vi.hoisted(() => ({
  hands: [] as Array<Record<string, unknown>>,
  inserted: [] as Array<Record<string, unknown>>,
  overridden: false,
  dryRun: false,
  advanceCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('../lib/scanWindow.js', () => ({
  ScanWindowError: class extends Error {},
  resolveScanWindow: async () => ({
    start: new Date('2026-12-19T00:00:00Z'),
    end: new Date('2026-12-19T01:00:00Z'),
    overridden: state.overridden,
    dryRun: state.dryRun,
  }),
}));

vi.mock('../lib/collusionScanState.js', () => ({
  MAX_SPAN_HOURS: 6,
  readScanState: async () => ({
    lastCoveredTo: new Date('2026-12-19T00:00:00Z'),
    secondsBehind: 1800,
  }),
  windowFromState: () => ({
    start: new Date('2026-12-19T00:00:00Z'),
    end: new Date('2026-12-19T00:30:00Z'),
  }),
  advanceScanState: async (args: Record<string, unknown>) => {
    state.advanceCalls.push(args);
    return { ok: true };
  },
}));

vi.mock('../lib/supabase.js', () => ({
  getSupabase: () => ({
    from: (table: string) => ({
      insert: async (rows: Array<Record<string, unknown>>) => {
        if (table === 'collusion_tracking') state.inserted.push(...rows);
        return { error: null, count: rows.length };
      },
    }),
  }),
}));

vi.mock('../lib/pagedSelectKeyset.js', () => ({
  pagedSelectKeyset: async (
    _build: unknown,
    opts: { onPage: (rows: Array<Record<string, unknown>>) => void },
  ) => {
    for (let i = 0; i < state.hands.length; i += 25) {
      opts.onPage(state.hands.slice(i, i + 25));
    }
    const last = state.hands[state.hands.length - 1];
    return {
      complete: true,
      hitBudget: false,
      cursorEnd: (last?.created_at as string | undefined) ?? null,
      pages: Math.max(1, Math.ceil(state.hands.length / 25)),
    };
  },
}));

import {
  collusionScan,
  MIN_HANDS_FOR_NON_VACUOUS_RECEIPT,
} from './collusion-scan.js';

const COLLUDER_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const COLLUDER_B = 'bbbbbbbb-0000-4000-8000-000000000002';
const VICTIM_C = 'cccccccc-0000-4000-8000-000000000003';
const NORMAL_D = 'dddddddd-0000-4000-8000-000000000004';
const NORMAL_E = 'eeeeeeee-0000-4000-8000-000000000005';
const HORSE_F = 'ffffffff-0000-4000-8000-000000000006';

function buildProductionHand(opts: {
  index: number;
  players: string[];
  winner: string;
  potBb?: number;
  actions: Array<{ userId: string; stage: string; action: string; offsetMs: number }>;
}) {
  const baseMs = Date.parse('2026-12-19T00:01:00Z') + opts.index * 10_000;
  return {
    id: `hand-${opts.index}`,
    table_id: 'table-canary',
    hand_number: opts.index,
    started_at: new Date(baseMs).toISOString(),
    ended_at: new Date(baseMs + 5_000).toISOString(),
    created_at: new Date(baseMs + 5_000).toISOString(),
    players: opts.players.map((userId, seatIdx) => ({ userId, seat: seatIdx + 1 })),
    winners: [{ userId: opts.winner }],
    actions: opts.actions.map((a) => ({
      userId: a.userId,
      stage: a.stage,
      action: a.action,
      timestamp: baseMs + a.offsetMs,
    })),
    pot_size: (opts.potBb ?? 20) * 2,
    big_blind: 2,
    small_blind: 1,
  };
}

function makeContext() {
  let captured: { body: Record<string, unknown>; status: number } = {
    body: {},
    status: 200,
  };
  const json = vi.fn((body: Record<string, unknown>, status?: number) => {
    captured = { body, status: status ?? 200 };
    return captured;
  });
  return {
    ctx: { json } as unknown as Context,
    get captured() {
      return captured;
    },
  };
}

beforeEach(() => {
  state.hands = [];
  state.inserted = [];
  state.overridden = false;
  state.dryRun = false;
  state.advanceCalls = [];
});

describe('/cron/collusion-scan non-vacuous receipts and synthetic canaries', () => {
  it('flags a known-bad collusion pair (soft-play + squeeze/dump) and emits a non-vacuous scan receipt', async () => {
    // 40 hands where COLLUDER_A squeezes preflop, VICTIM_C folds, and COLLUDER_A + COLLUDER_B
    // check down postflop with COLLUDER_B taking 38 of 40 pots (soft-play + chip-dump + win-rate anomaly).
    for (let i = 0; i < 40; i++) {
      const winner = i % 20 === 0 ? COLLUDER_A : COLLUDER_B;
      state.hands.push(
        buildProductionHand({
          index: i + 1,
          players: [COLLUDER_A, COLLUDER_B, VICTIM_C, HORSE_F],
          winner,
          potBb: 24,
          actions: [
            { userId: VICTIM_C, stage: 'preflop', action: 'call', offsetMs: 1_000 },
            { userId: COLLUDER_A, stage: 'preflop', action: 'raise', offsetMs: 2_500 },
            { userId: COLLUDER_B, stage: 'preflop', action: 'call', offsetMs: 2_750 },
            { userId: VICTIM_C, stage: 'preflop', action: 'fold', offsetMs: 4_200 },
            { userId: HORSE_F, stage: 'preflop', action: 'fold', offsetMs: 5_400 },
            { userId: COLLUDER_A, stage: 'flop', action: 'check', offsetMs: 6_000 },
            { userId: COLLUDER_B, stage: 'flop', action: 'check', offsetMs: 6_200 },
            { userId: COLLUDER_A, stage: 'turn', action: 'check', offsetMs: 7_000 },
            { userId: COLLUDER_B, stage: 'turn', action: 'check', offsetMs: 7_200 },
          ],
        }),
      );
    }

    // 140 normal contested room hands so population baselines reflect normal contested poker.
    const normalPool = [VICTIM_C, NORMAL_D, NORMAL_E, HORSE_F];
    for (let i = 0; i < 140; i++) {
      const p1 = normalPool[i % 4]!;
      const p2 = normalPool[(i + 1) % 4]!;
      const p3 = normalPool[(i + 2) % 4]!;
      const p4 = normalPool[(i + 3) % 4]!;
      state.hands.push(
        buildProductionHand({
          index: 100 + i,
          players: [p1, p2, p3, p4],
          winner: p1,
          potBb: 16,
          actions: [
            { userId: p1, stage: 'preflop', action: 'raise', offsetMs: 1_200 },
            { userId: p2, stage: 'preflop', action: 'call', offsetMs: 3_100 },
            { userId: p3, stage: 'preflop', action: 'fold', offsetMs: 4_900 },
            { userId: p4, stage: 'preflop', action: 'fold', offsetMs: 6_500 },
            { userId: p1, stage: 'flop', action: 'bet', offsetMs: 8_400 },
            { userId: p2, stage: 'flop', action: 'call', offsetMs: 10_800 },
          ],
        }),
      );
    }

    const mc = makeContext();
    await collusionScan(mc.ctx);
    const { captured } = mc;

    expect(captured.status).toBe(200);
    expect(captured.body).toMatchObject({
      ok: true,
      success: true,
      hands_scanned: 180,
      players_extracted: 720,
      seats_extracted: 720,
      winners_extracted: 180,
      actions_extracted: 40 * 9 + 140 * 6,
      state_advanced: true,
    });
    expect(Number(captured.body.pairs_evaluated)).toBeGreaterThanOrEqual(6);
    expect(captured.body.scan_receipt).toMatchObject({
      hands_scanned: 180,
      players_extracted: 720,
      actions_extracted: 1200,
    });

    const colluderPatterns = state.inserted
      .filter(
        (row) =>
          (row.player_a === COLLUDER_A && row.player_b === COLLUDER_B) ||
          (row.player_a === COLLUDER_B && row.player_b === COLLUDER_A),
      )
      .map((row) => row.pattern_type);

    expect(colluderPatterns).toContain('SOFT_PLAY');
    expect(colluderPatterns).toContain('CHIP_DUMP');
    expect(colluderPatterns).toContain('WIN_RATE_ANOMALY');
  });

  it('produces zero findings and a non-vacuous receipt on a clean normal-play fixture', async () => {
    const seats = [COLLUDER_A, COLLUDER_B, VICTIM_C, HORSE_F];
    for (let i = 0; i < 80; i++) {
      const actor1 = seats[i % 4]!;
      const actor2 = seats[(i + 1) % 4]!;
      const actor3 = seats[(i + 2) % 4]!;
      const actor4 = seats[(i + 3) % 4]!;
      state.hands.push(
        buildProductionHand({
          index: i + 1,
          players: seats,
          winner: actor1,
          potBb: 18,
          actions: [
            { userId: actor1, stage: 'preflop', action: 'raise', offsetMs: 1_500 },
            { userId: actor2, stage: 'preflop', action: 'call', offsetMs: 3_400 },
            { userId: actor3, stage: 'preflop', action: 'fold', offsetMs: 5_200 },
            { userId: actor4, stage: 'preflop', action: 'fold', offsetMs: 7_000 },
            { userId: actor1, stage: 'flop', action: 'bet', offsetMs: 9_100 },
            { userId: actor2, stage: 'flop', action: 'call', offsetMs: 11_300 },
          ],
        }),
      );
    }

    const mc = makeContext();
    await collusionScan(mc.ctx);
    const { captured } = mc;

    expect(captured.status).toBe(200);
    expect(captured.body).toMatchObject({
      ok: true,
      success: true,
      hands_scanned: 80,
      players_extracted: 320,
      actions_extracted: 480,
      pairs_evaluated: 6,
      findings: 0,
      inserted: 0,
      state_advanced: true,
    });
    expect(state.inserted).toHaveLength(0);
    expect(state.advanceCalls).toHaveLength(1);
  });

  it('fails loudly with HTTP 500 (ok: false) and refuses to advance cursor on malformed-schema blind scan', async () => {
    expect(MIN_HANDS_FOR_NON_VACUOUS_RECEIPT).toBe(5);
    // Simulate hand_history JSONB schema drift: >= 5 hands where players/winners/actions
    // carry unexpected key names so zero seats and zero actions are extracted.
    for (let i = 0; i < 8; i++) {
      state.hands.push({
        id: `drifted-${i}`,
        table_id: 'table-drift',
        hand_number: i + 1,
        started_at: '2026-12-19T00:05:00Z',
        ended_at: '2026-12-19T00:05:30Z',
        created_at: '2026-12-19T00:05:30Z',
        players: [
          { player_uuid: COLLUDER_A, seat_no: 1 },
          { player_uuid: COLLUDER_B, seat_no: 2 },
        ],
        winners: [{ winner_uuid: COLLUDER_B }],
        actions: [
          { actor_uuid: COLLUDER_A, kind: 'call', occurred_at_iso: '2026-12-19T00:05:10Z' },
        ],
        pot_size: 40,
        big_blind: 2,
        small_blind: 1,
      });
    }

    const mc = makeContext();
    await collusionScan(mc.ctx);
    const { captured } = mc;

    expect(captured.status).toBe(500);
    expect(captured.body).toMatchObject({
      ok: false,
      success: false,
      hands_scanned: 8,
      players_extracted: 0,
      actions_extracted: 0,
      pairs_evaluated: 0,
      state_advanced: false,
    });
    expect(String(captured.body.error)).toContain('blind scan');
    expect(state.inserted).toHaveLength(0);
    expect(state.advanceCalls).toHaveLength(0);
  });

  it('also fails loudly with HTTP 500 when players extract but winners and actions both drift to zero', async () => {
    for (let i = 0; i < 6; i++) {
      state.hands.push({
        id: `partial-drift-${i}`,
        table_id: 'table-drift',
        hand_number: i + 1,
        started_at: '2026-12-19T00:05:00Z',
        ended_at: '2026-12-19T00:05:30Z',
        created_at: '2026-12-19T00:05:30Z',
        players: [{ userId: COLLUDER_A }, { userId: COLLUDER_B }],
        winners: [{ winner_uuid: COLLUDER_B }],
        actions: [{ actor_uuid: COLLUDER_A }],
        pot_size: 40,
        big_blind: 2,
        small_blind: 1,
      });
    }

    const mc = makeContext();
    await collusionScan(mc.ctx);
    const { captured } = mc;

    expect(captured.status).toBe(500);
    expect(captured.body.ok).toBe(false);
    expect(state.advanceCalls).toHaveLength(0);
  });
});
