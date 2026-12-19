import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  analyzeCanonicalHand,
  computeWinnerPayouts,
} from '../lib/handHistoryContract.js';

const upsertedBatches: Array<{ rows: Array<Record<string, unknown>>; opts: Record<string, unknown> }> = [];
let mockHands: Array<Record<string, unknown>> = [];
let mockTables: Array<{ id: string; club_id: string }> = [];
let mockExistingStats: Array<Record<string, unknown>> = [];

const ACTUAL_PLAYER_STATS_COLUMNS = new Set([
  'id',
  'user_id',
  'club_id',
  'hands_played',
  'total_winnings',
  'total_losses',
  'total_rake',
  'vpip',
  'pfr',
  'updated_at',
  'tournaments_played',
  'tournaments_won',
  'hands_dealt',
  'sum_big_blind',
]);

vi.mock('../lib/supabase.js', () => ({
  getSupabase: () => ({
    from: (table: string) => {
      if (table === 'hand_history') {
        const chain = {
          gte: () => chain,
          not: () => chain,
          order: () => chain,
          or: () => chain,
          limit: async () => ({ data: mockHands, error: null }),
        };
        return { select: () => chain };
      }
      if (table === 'tables') {
        return {
          select: () => ({
            in: async () => ({ data: mockTables, error: null }),
          }),
        };
      }
      if (table === 'player_stats') {
        return {
          select: () => ({
            in: async () => ({ data: mockExistingStats, error: null }),
          }),
          upsert: async (
            payload: Record<string, unknown> | Array<Record<string, unknown>>,
            opts: Record<string, unknown>,
          ) => {
            const rows = Array.isArray(payload) ? payload : [payload];
            upsertedBatches.push({ rows, opts });
            return { error: null };
          },
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  }),
}));

import { playerStatsRefresh } from './player-stats-refresh.js';

describe('LAW: canonical hand_history contract & player-stats-refresh schema fidelity', () => {
  it('computes exact side-pot winner payouts, 3-bets, WTSD, and all_in VPIP/PFR without chips_invested', () => {
    const outcomes = analyzeCanonicalHand({
      id: 'hand-canonical-1',
      club_id: 'club-alpha',
      table_id: 'tbl-1',
      big_blind: 2,
      pot_size: 100,
      rake_amount: 3,
      created_at: '2026-12-19T12:00:00Z',
      // Canonical engine players[]: zero chips_invested!
      players: [
        { userId: 'u-main', seat: 1, stack: 0, cards: [] },
        { userId: 'u-side', seat: 2, stack: 60, cards: [] },
        { userId: 'u-folder', seat: 3, stack: 94, cards: [] },
      ],
      // Main pot 57 to u-main, side pot 40 to u-side (total 97 post-rake, NOT 50/50 split of 100!)
      winners: [
        { userId: 'u-main', amount: 57, potIndex: 0 },
        { userId: 'u-side', amount: 40, potIndex: 1 },
      ],
      actions: [
        { userId: 'u-main', seat: 1, stage: 'preflop', action: 'sb', amount: 1 },
        { userId: 'u-side', seat: 2, stage: 'preflop', action: 'bb', amount: 2 },
        { userId: 'u-folder', seat: 3, stage: 'preflop', action: 'raise', amount: 6 },
        { userId: 'u-main', seat: 1, stage: 'preflop', action: 'all_in', amount: 20 },
        { userId: 'u-side', seat: 2, stage: 'preflop', action: 'call', amount: 18 },
        { userId: 'u-folder', seat: 3, stage: 'preflop', action: 'fold', amount: 0 },
        { userId: 'u-side', seat: 2, stage: 'river', action: 'bet', amount: 31 },
        { userId: 'u-side', seat: 2, stage: 'river', action: 'return', amount: 31 },
      ],
    });

    const main = outcomes.get('u-main')!;
    const side = outcomes.get('u-side')!;
    const folder = outcomes.get('u-folder')!;

    expect(main.invested).toBe(20);
    expect(main.won).toBe(57);
    expect(main.netBb).toBe(18.5); // (57 - 20) / 2
    expect(main.vpip).toBe(true);
    expect(main.pfr).toBe(true);
    expect(main.threeBet).toBe(true); // shoved over u-folder's open raise!
    expect(main.reachedShowdown).toBe(true);

    expect(side.invested).toBe(20); // 2 + 18 + (31 - 31 returned uncalled)
    expect(side.won).toBe(40);
    expect(side.threeBet).toBe(false);
    expect(side.reachedShowdown).toBe(true);

    expect(folder.invested).toBe(6);
    expect(folder.won).toBe(0);
    expect(folder.netBb).toBe(-3);
    expect(folder.threeBet).toBe(false); // first open-raise is PFR, not 3-bet!
    expect(folder.reachedShowdown).toBe(false);

    expect(computeWinnerPayouts([{ userId: 'u-main', amount: 57 }], 100).get('u-main')).toBe(57);
  });

  it('upserts on (user_id,club_id) in deterministic key order, sends ONLY real player_stats columns, and never shrinks lifetime hands_played', async () => {
    upsertedBatches.length = 0;
    mockTables = [{ id: 'tbl-1', club_id: 'club-1' }];
    mockExistingStats = [
      {
        user_id: 'u-winner',
        club_id: 'club-1',
        hands_played: 450,
        hands_dealt: 455,
        total_rake: 82.5,
      },
    ];
    mockHands = [
      {
        id: 'hand-real-1',
        club_id: null, // forces lookup from tables.club_id
        table_id: 'tbl-1',
        hand_number: 1,
        rake_amount: 2,
        big_blind: 2,
        pot_size: 40,
        created_at: '2026-12-19T12:00:00.000Z',
        players: [
          { userId: 'u-winner', seat: 1, stack: 100 },
          { userId: 'u-loser', seat: 2, stack: 100 },
        ],
        winners: [{ userId: 'u-winner', amount: 38 }],
        actions: [
          { userId: 'u-winner', stage: 'preflop', action: 'sb', amount: 1 },
          { userId: 'u-loser', stage: 'preflop', action: 'bb', amount: 2 },
          { userId: 'u-winner', stage: 'preflop', action: 'raise', amount: 6 },
          { userId: 'u-loser', stage: 'preflop', action: 'all_in', amount: 20 },
          { userId: 'u-winner', stage: 'preflop', action: 'call', amount: 14 },
        ],
      },
    ];

    let capturedBody: Record<string, unknown> | null = null;
    const json = vi.fn((body: Record<string, unknown>, status = 200) => {
      capturedBody = body;
      return { body, status };
    });
    await playerStatsRefresh({
      req: { query: () => undefined },
      json,
    } as never);

    expect(upsertedBatches).toHaveLength(1);
    const { rows, opts } = upsertedBatches[0]!;
    expect(opts.onConflict).toBe('user_id,club_id');

    // Sorted strictly by user_id ASC, club_id ASC: u-loser before u-winner
    expect(rows.map((r) => `${r.user_id}:${r.club_id}`)).toEqual([
      'u-loser:club-1',
      'u-winner:club-1',
    ]);

    // Every upserted column MUST exist on public.player_stats in production!
    for (const row of rows) {
      for (const col of Object.keys(row)) {
        expect(
          ACTUAL_PLAYER_STATS_COLUMNS.has(col),
          `Column ${col} does not exist on public.player_stats`,
        ).toBe(true);
      }
    }

    const winnerUpsert = rows.find((r) => r.user_id === 'u-winner')!;
    const loserUpsert = rows.find((r) => r.user_id === 'u-loser')!;

    // Monotonic hands_played: max(450, 455, 1) = 455 (never overwritten down to 1!)
    expect(winnerUpsert.hands_played).toBe(455);
    expect(winnerUpsert.total_rake).toBe(82.5);
    expect(loserUpsert.hands_played).toBe(1);
    expect(loserUpsert.vpip).toBe(100);
    expect(loserUpsert.pfr).toBe(100);

    // Sample metrics report exact bb_per_100: winner (38 - 20)/2 = +9 bb => +900 bb/100; loser -20/2 = -10 bb => -1000 bb/100
    const sample = (capturedBody!.computed_metrics_sample ?? []) as Array<Record<string, unknown>>;
    expect(sample.find((s) => s.user_id === 'u-winner')!.bb_per_100).toBe(900);
    expect(sample.find((s) => s.user_id === 'u-loser')!.bb_per_100).toBe(-1000);
  });

  it('uses keyset pagination (.order created_at, id + .limit) on hand_history', () => {
    const src = readFileSync(resolve(__dirname, './player-stats-refresh.ts'), 'utf8');
    expect(src).toContain(".order('created_at', { ascending: true })");
    expect(src).toContain(".order('id', { ascending: true })");
    expect(src).toContain('.limit(PAGE_SIZE)');
    expect(src).toContain("{ onConflict: 'user_id,club_id' }");
  });
});
