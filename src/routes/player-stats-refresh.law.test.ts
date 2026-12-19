import { describe, expect, it, vi } from 'vitest';

const upserted: Array<Record<string, unknown>> = [];
let mockHands: Array<Record<string, unknown>> = [];

vi.mock('../lib/supabase.js', () => ({
  getSupabase: () => ({
    from: (table: string) => {
      if (table === 'hand_history') {
        return {
          select: () => ({
            gte: () => ({
              not: async () => ({ data: mockHands, error: null }),
            }),
          }),
        };
      }
      if (table === 'player_stats') {
        return {
          upsert: async (row: Record<string, unknown>) => {
            upserted.push(row);
            return { error: null };
          },
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  }),
}));

import { playerStatsRefresh } from './player-stats-refresh.js';

describe('player-stats-refresh reads real engine hand_history.actions[] and all_in verbs', () => {
  it('computes net bb_per_100 from actions[] without chips_invested and counts preflop all_in as VPIP/PFR', async () => {
    upserted.length = 0;
    mockHands = [
      {
        id: 'hand-real-1',
        table_id: 'tbl-1',
        hand_number: 1,
        rake_amount: 0,
        big_blind: 2,
        pot_size: 40,
        created_at: new Date().toISOString(),
        // Real engine players[] shape: NO chips_invested field!
        players: [
          { userId: 'u-winner', seat: 1, stack: 100 },
          { userId: 'u-loser', seat: 2, stack: 100 },
        ],
        winners: [{ userId: 'u-winner' }],
        actions: [
          { userId: 'u-winner', stage: 'preflop', action: 'sb', amount: 1 },
          { userId: 'u-loser', stage: 'preflop', action: 'bb', amount: 2 },
          { userId: 'u-winner', stage: 'preflop', action: 'raise', amount: 6 },
          { userId: 'u-loser', stage: 'preflop', action: 'all_in', amount: 20 },
          { userId: 'u-winner', stage: 'preflop', action: 'call', amount: 14 },
        ],
      },
    ];

    const json = vi.fn((body: unknown, status = 200) => ({ body, status }));
    await playerStatsRefresh({ json } as never);

    const winnerRow = upserted.find((r) => r.user_id === 'u-winner');
    const loserRow = upserted.find((r) => r.user_id === 'u-loser');
    expect(winnerRow).toBeDefined();
    expect(loserRow).toBeDefined();

    // Both invested 20 chips (10 bb); pot = 40 chips (20 bb).
    // Winner net = (40 - 20) / 2 = +10 bb over 1 hand => +1000 bb/100.
    // Loser net = -20 / 2 = -10 bb over 1 hand => -1000 bb/100.
    expect(winnerRow!.bb_per_100).toBe(1000);
    expect(loserRow!.bb_per_100).toBe(-1000);

    // u-loser preflop action was 'all_in' (underscore): must count as VPIP=100% and PFR=100%.
    expect(loserRow!.vpip).toBe(100);
    expect(loserRow!.pfr).toBe(100);
  });
});
