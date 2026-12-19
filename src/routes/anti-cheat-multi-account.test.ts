import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'hono';
import { getSupabase, getSupabaseWithTimeout } from '../lib/supabase.js';
import { resolveScanWindow } from '../lib/scanWindow.js';
import { refreshOneStaleSource } from '../lib/sharedIpRanges.js';
import {
  antiCheatMultiAccount,
  MIN_EVENTS_FOR_NON_VACUOUS_RECEIPT,
} from './anti-cheat-multi-account.js';

vi.mock('../lib/supabase.js', () => ({
  getSupabase: vi.fn(),
  getSupabaseWithTimeout: vi.fn(),
}));

vi.mock('../lib/scanWindow.js', () => ({
  resolveScanWindow: vi.fn(),
  dedupeSinceFor: () => new Date('2026-12-12T00:00:00Z'),
  ScanWindowError: class extends Error {},
}));

vi.mock('../lib/sharedIpRanges.js', () => ({
  refreshOneStaleSource: vi.fn(async () => ({ source: 'cloudflare', count: 15 })),
}));

interface MultiAccountFixtureOpts {
  sightings: Array<Record<string, unknown>>;
  sightingsCount?: number;
  sightingsError?: { message: string } | null;
  rpcPairs?: Array<Record<string, unknown>> | unknown;
  rpcError?: { message: string } | null;
  existingFlags?: Array<{ player_id: string; reason: string }>;
}

function setupMultiAccountDb(opts: MultiAccountFixtureOpts) {
  const insertedFlags: Array<Record<string, unknown>> = [];
  const existingFlags = opts.existingFlags ?? [];

  const from = (table: string) => {
    if (table === 'anti_cheat_device_sightings') {
      const q: Record<string, unknown> = {
        select: () => q,
        gte: () => q,
        lt: () => q,
        order: () => q,
        limit: () => q,
        then: (resolve: (value: unknown) => unknown) =>
          Promise.resolve(
            resolve(
              opts.sightingsError
                ? { data: null, count: null, error: opts.sightingsError }
                : {
                    data: opts.sightings,
                    count: opts.sightingsCount ?? opts.sightings.length,
                    error: null,
                  },
            ),
          ),
      };
      return q;
    }

    if (table === 'anti_cheat_flags') {
      let playerIdFilter = '';
      let otherIdNeedle = '';
      const q: Record<string, unknown> = {
        select: () => q,
        eq: (col: string, val: string) => {
          if (col === 'player_id') playerIdFilter = val;
          return q;
        },
        in: () => q,
        gte: () => q,
        like: (_col: string, pattern: string) => {
          otherIdNeedle = pattern.replace(/%/g, '');
          return q;
        },
        limit: () => q,
        then: (resolve: (value: unknown) => unknown) => {
          const matches = existingFlags.filter(
            (f) => f.player_id === playerIdFilter && f.reason.includes(otherIdNeedle),
          );
          return Promise.resolve(resolve({ data: matches, error: null }));
        },
        insert: async (row: Record<string, unknown>) => {
          insertedFlags.push(row);
          return { error: null };
        },
      };
      return q;
    }

    throw new Error(`Unexpected table ${table}`);
  };

  const rpc = async (name: string) => {
    if (name !== 'detect_multi_account_v3') {
      return { data: null, error: { message: `unexpected rpc ${name}` } };
    }
    if (opts.rpcError) {
      return { data: null, error: opts.rpcError };
    }
    return { data: opts.rpcPairs ?? [], error: null };
  };

  const client = { from, rpc } as unknown as ReturnType<typeof getSupabase>;
  vi.mocked(getSupabase).mockReturnValue(client);
  vi.mocked(getSupabaseWithTimeout).mockReturnValue(client);
  return { insertedFlags };
}

function makeContext(dryRun = false) {
  vi.mocked(resolveScanWindow).mockResolvedValue({
    start: new Date('2026-12-05T00:00:00Z'),
    end: new Date('2026-12-19T00:00:00Z'),
    dryRun,
    overridden: false,
  });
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
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('/cron/anti-cheat-multi-account non-vacuous receipts and synthetic canaries', () => {
  it('flags a known-bad 3-account ring (human and horse accounts treated identically per CLAUDE.md 10.5) and reports non-vacuous scan receipt', async () => {
    const RING_A = '11111111-1111-4111-8111-111111111111';
    const RING_B = '22222222-2222-4222-8222-222222222222';
    const RING_HORSE_C = '33333333-3333-4333-8333-333333333333';
    const SHARED_DEV = 'aaaa1111-bbbb-4ccc-8ddd-eeeeffff0001';
    const SHARED_IP = '198.51.100.44';

    const sightings = [
      { user_id: RING_A, device_id: SHARED_DEV, ip: SHARED_IP },
      { user_id: RING_B, device_id: SHARED_DEV, ip: SHARED_IP },
      { user_id: RING_HORSE_C, device_id: SHARED_DEV, ip: SHARED_IP },
      ...Array.from({ length: 10 }, (_, idx) => ({
        user_id: `clean-user-${idx}`,
        device_id: `clean-dev-${idx}`,
        ip: `203.0.113.${10 + idx}`,
      })),
    ];

    const rpcPairs = [
      {
        user_a: RING_A,
        user_b: RING_B,
        severity: 'critical',
        evidence: ['same_device', 'same_hands', 'shared_household_ip'],
        shared_devices: 1,
        shared_ips: 1,
        ips: [SHARED_IP],
        shared_hands: 18,
        hand_numbers: [9001, 9002, 9003],
      },
      {
        user_a: RING_A,
        user_b: RING_HORSE_C,
        severity: 'critical',
        evidence: ['same_device', 'same_hands'],
        shared_devices: 1,
        shared_ips: 1,
        ips: [SHARED_IP],
        shared_hands: 12,
        hand_numbers: [9010, 9011],
      },
      {
        user_a: RING_B,
        user_b: RING_HORSE_C,
        severity: 'high',
        evidence: ['same_device'],
        shared_devices: 1,
        shared_ips: 1,
        ips: [SHARED_IP],
        shared_hands: 0,
        hand_numbers: [],
      },
    ];

    const { insertedFlags } = setupMultiAccountDb({ sightings, rpcPairs });
    const mc = makeContext();
    await antiCheatMultiAccount(mc.ctx);
    const { captured } = mc;

    expect(captured.status).toBe(200);
    expect(captured.body).toMatchObject({
      ok: true,
      detector: 'multi_account_v3',
      events_scanned: 13,
      sessions_scanned: 13,
      distinct_users_extracted: 13,
      distinct_devices_extracted: 11,
      distinct_ips_extracted: 11,
      distinct_signals_extracted: 22,
      pairs_scanned: 3,
      flags_written: 6,
      flags_skipped_existing: 0,
    });
    expect(Number(captured.body.clusters_evaluated)).toBeGreaterThanOrEqual(22);
    expect(insertedFlags).toHaveLength(6);
    expect(insertedFlags.filter((f) => f.player_id === RING_HORSE_C)).toHaveLength(2);
    expect(vi.mocked(refreshOneStaleSource)).toHaveBeenCalledTimes(1);
  });

  it('returns 200 OK with zero flags and non-vacuous receipt on a clean single-account population', async () => {
    const sightings = Array.from({ length: 15 }, (_, idx) => ({
      user_id: `single-user-${idx}`,
      device_id: `single-device-${idx}`,
      ip: `192.0.2.${20 + idx}`,
    }));

    const { insertedFlags } = setupMultiAccountDb({ sightings, rpcPairs: [] });
    const mc = makeContext();
    await antiCheatMultiAccount(mc.ctx);
    const { captured } = mc;

    expect(captured.status).toBe(200);
    expect(captured.body).toMatchObject({
      ok: true,
      events_scanned: 15,
      sessions_scanned: 15,
      distinct_users_extracted: 15,
      distinct_signals_extracted: 30,
      clusters_evaluated: 30,
      pairs_scanned: 0,
      flags_written: 0,
    });
    expect(insertedFlags).toHaveLength(0);
  });

  it('fails loudly with HTTP 500 (ok: false) when >= 10 session rows have 0 extractable IP/device/user signals', async () => {
    expect(MIN_EVENTS_FOR_NON_VACUOUS_RECEIPT).toBe(10);
    // Simulate schema drift or empty device_id + ip on >= 10 session sighting rows.
    const driftedSightings = Array.from({ length: 12 }, (_, idx) => ({
      account_uuid: `drifted-user-${idx}`,
      fingerprint_hash: `fp-${idx}`,
      client_addr: `198.51.100.${idx}`,
    }));

    const { insertedFlags } = setupMultiAccountDb({
      sightings: driftedSightings,
      rpcPairs: [],
    });
    const mc = makeContext();
    await antiCheatMultiAccount(mc.ctx);
    const { captured } = mc;

    expect(captured.status).toBe(500);
    expect(captured.body).toMatchObject({
      ok: false,
      detector: 'multi_account_v3',
      events_scanned: 12,
      sessions_scanned: 12,
      distinct_signals_extracted: 0,
    });
    expect(String(captured.body.error)).toContain('blind scan');
    expect(insertedFlags).toHaveLength(0);
    expect(vi.mocked(refreshOneStaleSource)).not.toHaveBeenCalled();
  });

  it('fails loudly with HTTP 500 (ok: false) when sightings carry user_id but blank device_id and ip across >= 10 rows', async () => {
    const emptySignalSightings = Array.from({ length: 10 }, (_, idx) => ({
      user_id: `user-${idx}`,
      device_id: '',
      ip: '   ',
    }));

    const { insertedFlags } = setupMultiAccountDb({
      sightings: emptySignalSightings,
      rpcPairs: [],
    });
    const mc = makeContext();
    await antiCheatMultiAccount(mc.ctx);
    const { captured } = mc;

    expect(captured.status).toBe(500);
    expect(captured.body.ok).toBe(false);
    expect(captured.body.distinct_signals_extracted).toBe(0);
    expect(insertedFlags).toHaveLength(0);
  });

  it('fails loudly with HTTP 500 (ok: false) when detect_multi_account_v3 returns malformed candidate rows with 0 extractable signals', async () => {
    const sightings = [
      { user_id: 'u-1', device_id: 'd-1', ip: '198.51.100.1' },
      { user_id: 'u-2', device_id: 'd-1', ip: '198.51.100.1' },
    ];
    const malformedRpcRows = [
      { account_a: 'u-1', account_b: 'u-2', verdict: 'critical' },
    ];

    const { insertedFlags } = setupMultiAccountDb({
      sightings,
      rpcPairs: malformedRpcRows,
    });
    const mc = makeContext();
    await antiCheatMultiAccount(mc.ctx);
    const { captured } = mc;

    expect(captured.status).toBe(500);
    expect(captured.body.ok).toBe(false);
    expect(String(captured.body.error)).toContain('detect_multi_account_v3 blind scan');
    expect(insertedFlags).toHaveLength(0);
  });
});
