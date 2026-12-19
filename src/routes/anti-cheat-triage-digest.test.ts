import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import type { Context } from 'hono';
import { getSupabaseWithTimeout } from '../lib/supabase.js';
import {
  antiCheatTriageDigest,
  DEFAULT_FROM_EMAIL,
  DRY_RUN_NOTE,
  OUTPUT_DASHES_RE,
  OUTPUT_EMOJI_RE,
  parseReasonMetrics,
  renderAntiCheatTriageSection,
  RESEND_URL,
  resolveTriageRecipients,
  type AntiCheatTriageDigestResult,
} from './anti-cheat-triage-digest.js';

vi.mock('../lib/supabase.js', () => ({
  getSupabaseWithTimeout: vi.fn(),
}));

const NOW = new Date('2026-12-19T12:00:00Z');
const TEST_KEY = 're_test_secret_key_abcdef123456';
const TEST_RECIPIENTS = 'ops-lead@example.test, security@example.test';
const RECIPIENT_LIST = ['ops-lead@example.test', 'security@example.test'];

interface FlagDbOpts {
  recentRows?: Array<Record<string, unknown>>;
  recentCount?: number;
  recentError?: { message: string } | null;
  backlogRows?: Array<Record<string, unknown>>;
  backlogCount?: number;
  backlogError?: { message: string } | null;
}

function makeBacklog112(): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  // Oldest row back to Oct 26, 2026
  rows.push({
    id: 'flag-oct26',
    flag_type: 'multi_account',
    severity: 'medium',
    flagged_at: '2026-10-26T14:22:00Z',
  });
  for (let i = 1; i < 105; i++) {
    rows.push({
      id: `flag-old-${i}`,
      flag_type: i % 3 === 0 ? 'collusion' : i % 3 === 1 ? 'multi_account' : 'bot_timing',
      severity: i % 5 === 0 ? 'high' : 'medium',
      flagged_at: new Date(Date.parse('2026-11-01T00:00:00Z') + i * 3600_000 * 6).toISOString(),
    });
  }
  // 7 rows opened within the last 7 days
  for (let i = 0; i < 7; i++) {
    rows.push({
      id: `flag-recent-${i}`,
      flag_type: i % 2 === 0 ? 'collusion' : 'bot_timing',
      severity: i === 0 ? 'critical' : 'high',
      flagged_at: new Date(NOW.getTime() - (i + 1) * 12 * 3600_000).toISOString(),
    });
  }
  return rows; // 1 + 104 + 7 = 112 rows
}

function setupFlagsDb(opts: FlagDbOpts = {}) {
  let selectCall = 0;
  const from = (table: string) => {
    if (table !== 'anti_cheat_flags') {
      throw new Error(`Unexpected table ${table}`);
    }
    const callIdx = selectCall++;
    const q: Record<string, unknown> = {
      select: () => q,
      eq: () => q,
      in: () => q,
      gte: () => q,
      lt: () => q,
      order: () => q,
      limit: () => q,
      then: (resolve: (value: unknown) => unknown) => {
        if (callIdx === 0) {
          if (opts.recentError) {
            return Promise.resolve(resolve({ data: null, count: null, error: opts.recentError }));
          }
          const rows = opts.recentRows ?? [];
          return Promise.resolve(
            resolve({
              data: rows,
              count: opts.recentCount ?? rows.length,
              error: null,
            }),
          );
        }
        if (opts.backlogError) {
          return Promise.resolve(resolve({ data: null, count: null, error: opts.backlogError }));
        }
        const rows = opts.backlogRows ?? makeBacklog112();
        return Promise.resolve(
          resolve({
            data: rows,
            count: opts.backlogCount ?? rows.length,
            error: null,
          }),
        );
      },
    };
    return q;
  };

  vi.mocked(getSupabaseWithTimeout).mockReturnValue({ from } as never);
}

function makeContext(query: Record<string, string> = {}) {
  let captured: { body: unknown; status: number } = { body: null, status: 200 };
  const ctx = {
    req: {
      query: (k: string) => query[k],
    },
    json: (body: unknown, status?: number) => {
      captured = { body, status: status ?? 200 };
      return captured;
    },
  } as unknown as Context;
  return {
    ctx,
    get captured() {
      return captured;
    },
  };
}

let fetcher: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  fetcher = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ id: 'email_triage_001' }),
  });
  vi.stubGlobal('fetch', fetcher);
  vi.stubEnv('ANTI_CHEAT_DIGEST_EMAIL', TEST_RECIPIENTS);
  vi.stubEnv('OPS_ALERT_EMAIL', '');
  vi.stubEnv('FLEET_DIGEST_EMAIL', '');
  vi.stubEnv('RESEND_API_KEY', TEST_KEY);
  vi.stubEnv('RESEND_FROM_EMAIL', '');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('/cron/anti-cheat-triage-digest', () => {
  const sampleNewFlags = [
    {
      id: 'flag-crit-1',
      player_id: '11111111-2222-4333-8444-555555555555',
      flag_type: 'collusion',
      severity: 'critical',
      status: 'open',
      flagged_at: '2026-12-19T10:15:00Z',
      reason: JSON.stringify({
        detector: 'chip_dump_pair_v3',
        role: 'giver',
        counterparty_user_id: '99999999-8888-4777-8666-444444444444',
        hands_together: 45,
        giver_loss_ratio: 0.911,
        net_chips_transferred: 12400,
        net_big_blinds_transferred: 248,
        giver_win_rate_excluding_pair: 0.58,
      }),
    },
    {
      id: 'flag-high-1',
      player_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      flag_type: 'multi_account',
      severity: 'high',
      status: 'open',
      flagged_at: '2026-12-19T08:40:00Z',
      reason: JSON.stringify({
        detector: 'multi_account_v3',
        other_user_ids: ['bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'],
        evidence: ['same_device', 'same_hands'],
        shared_devices: 1,
        shared_ips: 2,
        ips: ['198.51.100.77', '203.0.113.88'],
        shared_hands: 19,
        raw_secret_note: `Bearer ${TEST_KEY}`,
      }),
    },
    {
      id: 'flag-high-2',
      player_id: 'cccccccc-dddd-4eee-8fff-111111111111',
      flag_type: 'bot_timing',
      severity: 'high',
      status: 'open',
      flagged_at: '2026-12-19T06:00:00Z',
      reason: JSON.stringify({
        detector: 'bot_timing_v1',
        actions_sampled: 612,
        mean_delta_ms: 118.4,
        std_delta_ms: 14.2,
      }),
    },
  ];

  it('sends one concise triage email when new high/critical flags exist, summarizing top flags and the 112-row backlog without leaking IPs or secrets', async () => {
    setupFlagsDb({ recentRows: sampleNewFlags });
    const mc = makeContext();
    await antiCheatTriageDigest(mc.ctx);

    expect(mc.captured.status).toBe(200);
    const body = mc.captured.body as AntiCheatTriageDigestResult;
    expect(body).toMatchObject({
      ok: true,
      dry_run: false,
      force: false,
      should_send: true,
      sent: 1,
      recipients: 2,
      recipient_source: 'ANTI_CHEAT_DIGEST_EMAIL',
      resend_id: 'email_triage_001',
    });
    expect(body.new_flags.total).toBe(3);
    expect(body.new_flags.by_severity).toEqual({ critical: 1, high: 2 });
    expect(body.new_flags.by_flag_type).toEqual({
      collusion: 1,
      multi_account: 1,
      bot_timing: 1,
    });
    expect(body.backlog).toMatchObject({
      total_open: 112,
      open_over_7d: 105,
      oldest_open_at: '2026-10-26T14:22:00Z',
    });
    // Live response omits email body to stay compact in cron_execution_log.result
    expect(body.text).toBeUndefined();

    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(RESEND_URL);
    expect(init.headers).toEqual({
      Authorization: `Bearer ${TEST_KEY}`,
      'Content-Type': 'application/json',
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const payload = JSON.parse(String(init.body)) as {
      from: string;
      to: string[];
      subject: string;
      text: string;
    };
    expect(payload.from).toBe(DEFAULT_FROM_EMAIL);
    expect(payload.to).toEqual(RECIPIENT_LIST);
    expect(payload.subject).toContain('3 new high/critical');
    expect(payload.subject).toContain('112 open total');
    expect(payload.text).toContain('Total open: 112');
    expect(payload.text).toContain('Open over 7d: 105');
    expect(payload.text).toContain('2026-10-26 14:22 UTC');
    expect(payload.text).toContain('chip_dump_pair_v3');
    expect(payload.text).toContain('hands_together=45');

    // Zero raw IP addresses, zero secrets, zero recipient addresses in JSON receipt, zero em-dashes/emojis
    const serializedBody = JSON.stringify(body);
    expect(serializedBody).not.toContain('198.51.100.77');
    expect(serializedBody).not.toContain(TEST_KEY);
    for (const addr of RECIPIENT_LIST) {
      expect(serializedBody).not.toContain(addr);
    }
    expect(payload.text).not.toContain('198.51.100.77');
    expect(payload.text).not.toContain(TEST_KEY);
    expect(OUTPUT_DASHES_RE.test(payload.subject)).toBe(false);
    expect(OUTPUT_DASHES_RE.test(payload.text)).toBe(false);
    expect(OUTPUT_EMOJI_RE.test(payload.subject)).toBe(false);
    expect(OUTPUT_EMOJI_RE.test(payload.text)).toBe(false);
  });

  it('caps top_flags at 10 sorted with critical ahead of high', async () => {
    const fifteenFlags = Array.from({ length: 15 }, (_, idx) => ({
      id: `f-${idx}`,
      player_id: `player-${idx}`,
      flag_type: 'collusion',
      severity: idx % 3 === 0 ? 'critical' : 'high',
      status: 'open',
      flagged_at: new Date(NOW.getTime() - idx * 60_000).toISOString(),
      reason: JSON.stringify({ detector: 'chip_dump_pair_v3', hands_together: 30 + idx }),
    }));
    setupFlagsDb({ recentRows: fifteenFlags });
    const mc = makeContext({ dry_run: '1' });
    await antiCheatTriageDigest(mc.ctx);

    const body = mc.captured.body as AntiCheatTriageDigestResult;
    expect(body.new_flags.total).toBe(15);
    expect(body.new_flags.top_flags).toHaveLength(10);
    // All 5 critical flags (idx 0, 3, 6, 9, 12) must appear first
    expect(body.new_flags.top_flags.slice(0, 5).every((f) => f.severity === 'critical')).toBe(true);
  });

  it('sends zero email spam and returns 200 OK summary on a quiet 24h window (unless force=1)', async () => {
    setupFlagsDb({ recentRows: [] });
    const mc = makeContext();
    await antiCheatTriageDigest(mc.ctx);

    expect(mc.captured.status).toBe(200);
    const body = mc.captured.body as AntiCheatTriageDigestResult;
    expect(body).toMatchObject({
      ok: true,
      dry_run: false,
      force: false,
      should_send: false,
      sent: 0,
      skipped: 'quiet_window',
    });
    expect(body.backlog.total_open).toBe(112);
    expect(fetcher).not.toHaveBeenCalled();

    // With force=1 on the same quiet window, it sends the backlog summary email
    setupFlagsDb({ recentRows: [] });
    const forced = makeContext({ force: '1' });
    await antiCheatTriageDigest(forced.ctx);
    expect(forced.captured.status).toBe(200);
    expect((forced.captured.body as AntiCheatTriageDigestResult).sent).toBe(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('returns the full JSON receipt and rendered text on dry_run=1 without calling Resend', async () => {
    vi.stubEnv('ANTI_CHEAT_DIGEST_EMAIL', '');
    vi.stubEnv('RESEND_API_KEY', '');
    setupFlagsDb({ recentRows: sampleNewFlags });

    const mc = makeContext({ dry_run: '1' });
    await antiCheatTriageDigest(mc.ctx);

    expect(mc.captured.status).toBe(200);
    const body = mc.captured.body as AntiCheatTriageDigestResult;
    expect(body).toMatchObject({
      ok: true,
      dry_run: true,
      should_send: true,
      sent: 0,
      recipients: 0,
      recipient_source: 'unset',
    });
    expect(body.notes).toContain(DRY_RUN_NOTE);
    expect(typeof body.text).toBe('string');
    expect(body.text).toContain('Smarter.Poker anti-cheat operator triage digest');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('fails closed with HTTP 500 when anti_cheat_flags DB queries error', async () => {
    setupFlagsDb({ recentError: { message: 'connection terminated unexpectedly' } });
    const mc = makeContext();
    await antiCheatTriageDigest(mc.ctx);

    expect(mc.captured.status).toBe(500);
    expect(mc.captured.body).toEqual({
      ok: false,
      error: 'anti_cheat_flags recent query failed: connection terminated unexpectedly',
    });
    expect(fetcher).not.toHaveBeenCalled();

    setupFlagsDb({
      recentRows: sampleNewFlags,
      backlogError: { message: 'statement timeout' },
    });
    const mc2 = makeContext();
    await antiCheatTriageDigest(mc2.ctx);
    expect(mc2.captured.status).toBe(500);
    expect(mc2.captured.body).toEqual({
      ok: false,
      error: 'anti_cheat_flags backlog query failed: statement timeout',
    });
  });

  it('returns HTTP 500 on Resend HTTP error or network timeout with key and recipient addresses redacted', async () => {
    setupFlagsDb({ recentRows: sampleNewFlags });
    fetcher.mockResolvedValueOnce({
      ok: false,
      status: 502,
      text: async () => `upstream body mentioning ${TEST_KEY}`,
    });

    const mcHttp = makeContext();
    await antiCheatTriageDigest(mcHttp.ctx);
    expect(mcHttp.captured.status).toBe(500);
    expect(mcHttp.captured.body).toEqual({ ok: false, error: 'resend HTTP 502' });

    setupFlagsDb({ recentRows: sampleNewFlags });
    fetcher.mockRejectedValueOnce(
      Object.assign(
        new TypeError(`network error delivering to ${RECIPIENT_LIST[0]} using ${TEST_KEY}`),
        { cause: { code: 'ECONNRESET' } },
      ),
    );
    const mcNet = makeContext();
    await antiCheatTriageDigest(mcNet.ctx);
    expect(mcNet.captured.status).toBe(500);
    const errText = (mcNet.captured.body as { error: string }).error;
    expect(errText).toContain('(ECONNRESET)');
    expect(errText).not.toContain(TEST_KEY);
    for (const addr of RECIPIENT_LIST) {
      expect(errText).not.toContain(addr);
    }
  });

  it('exports reusable helpers and is registered behind /cron/* auth middleware in src/index.ts', () => {
    expect(
      resolveTriageRecipients({
        ANTI_CHEAT_DIGEST_EMAIL: '',
        OPS_ALERT_EMAIL: 'ops@example.test',
      }),
    ).toEqual({
      recipients: ['ops@example.test'],
      source: 'OPS_ALERT_EMAIL',
    });

    const parsed = parseReasonMetrics(
      JSON.stringify({
        detector: 'multi_account_v3',
        other_user_ids: ['u-peer'],
        shared_devices: 2,
        ips: ['192.0.2.9'],
        secret: TEST_KEY,
      }),
    );
    expect(parsed).toEqual({
      detector: 'multi_account_v3',
      counterparty_id: 'u-peer',
      metrics: { shared_devices: 2 },
    });

    const rendered = renderAntiCheatTriageSection({
      window: {
        hours: 24,
        since: '2026-12-18T12:00:00Z',
        until: '2026-12-19T12:00:00Z',
      },
      new_flags: {
        total: 0,
        truncated: false,
        by_severity: { critical: 0, high: 0 },
        by_flag_type: {},
        top_flags: [],
      },
      backlog: {
        total_open: 112,
        open_over_7d: 105,
        oldest_open_at: '2026-10-26T14:22:00Z',
        sampled_rows: 112,
        truncated: false,
        by_flag_type: { multi_account: 60, collusion: 52 },
        by_severity: { high: 22, medium: 90 },
      },
    });
    expect(rendered.text).toContain('Total open: 112');

    const indexSrc = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
    const authIdx = indexSrc.indexOf("app.use('/cron/*', requireCronSecret);");
    const getIdx = indexSrc.indexOf("app.get('/cron/anti-cheat-triage-digest', antiCheatTriageDigest);");
    const postIdx = indexSrc.indexOf("app.post('/cron/anti-cheat-triage-digest', antiCheatTriageDigest);");
    expect(authIdx).toBeGreaterThan(-1);
    expect(getIdx).toBeGreaterThan(authIdx);
    expect(postIdx).toBeGreaterThan(getIdx);
  });
});
