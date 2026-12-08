/**
 * ONE OUTAGE IS ONE ALERT.
 *
 * 2026-12-07: the Ops Mac was off from 03:08 to 10:10 Chicago and the
 * PokerAtlas scraper with it. This watchdog runs every two hours; it opened
 * three separate critical ScraperDead inbox rows (12:00, 14:00 and 16:00 UTC)
 * for that one outage, because the firing event key was built from
 * last_alert_ms, which every alert moves. The key is now built from the
 * outage's own identity, fixed at its first alert and kept until recovery.
 *
 * These tests drive the real route through an outage with a stateful
 * scraper_watchdog_state, and read the event keys it sends to the inbox.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({
  state: new Map<string, string>(),
  lastScrape: { at: new Date(0) },
  recorded: [] as Array<{ eventKey: string; alertname: string; status: string; payload: Record<string, unknown> }>,
}));

vi.mock('../lib/supabase.js', () => ({
  getSupabase: () => ({
    from: (table: string) => {
      let key: string | null = null;
      const c: Record<string, unknown> = {};
      c.select = () => c;
      c.order = () => c;
      c.eq = (column: string, value: string) => {
        if (column === 'key') key = value;
        return c;
      };
      c.limit = async () => ({
        data: [{ scrape_timestamp: h.lastScrape.at.toISOString() }],
        count: 500,
        error: null,
      });
      c.maybeSingle = async () => {
        if (table !== 'scraper_watchdog_state' || key === null) return { data: null, error: null };
        const value = h.state.get(key);
        return { data: value === undefined ? null : { value }, error: null };
      };
      c.upsert = async (row: { key: string; value: string }) => {
        if (table === 'scraper_watchdog_state') h.state.set(row.key, row.value);
        return { data: null, error: null };
      };
      return c;
    },
  }),
}));

vi.mock('../lib/operationalAlerts.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/operationalAlerts.js')>();
  return {
    ...actual,
    recordOperationalAlert: vi.fn(async (input: {
      eventKey: string; alertname: string; status: string; payload: Record<string, unknown>;
    }) => {
      h.recorded.push({
        eventKey: input.eventKey, alertname: input.alertname, status: input.status, payload: input.payload,
      });
      return { id: h.recorded.length, source: 'workers.scraper-watchdog', eventKey: input.eventKey };
    }),
  };
});

vi.mock('../lib/operationalAlertResolution.js', () => ({
  resolveOpenOperationalAlerts: vi.fn(async () => ({ resolvedKeys: [], receipts: [] })),
}));

import { firingEpisodeKeyMs, scraperWatchdog } from './scraper-watchdog.js';
import { resolvedTwinEventKey } from '../lib/operationalAlerts.js';

const ctx = () =>
  ({ json: (body: unknown, status?: number) => ({ body, status: status ?? 200 }) }) as unknown as Parameters<
    typeof scraperWatchdog
  >[0];

async function checkAt(iso: string): Promise<void> {
  vi.setSystemTime(new Date(iso));
  await scraperWatchdog(ctx());
}

const firing = (alertname: string) => h.recorded.filter((r) => r.status === 'firing' && r.alertname === alertname);
const resolved = () => h.recorded.filter((r) => r.status === 'resolved');

beforeEach(() => {
  vi.useFakeTimers();
  h.state.clear();
  h.recorded.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

describe('one outage is one alert', () => {
  it('the 2026-12-07 outage: three two-hourly DEAD checks land on one event key', async () => {
    h.lastScrape.at = new Date('2026-12-07T09:07:00Z');
    await checkAt('2026-12-07T12:00:02Z');
    await checkAt('2026-12-07T14:00:02Z');
    await checkAt('2026-12-07T16:00:02Z');

    const dead = firing('ScraperDead');
    expect(dead).toHaveLength(3);
    expect(new Set(dead.map((r) => r.eventKey)).size).toBe(1);

    // The scraper came back at boot; the next check clears the one row.
    h.lastScrape.at = new Date('2026-12-07T17:53:00Z');
    await checkAt('2026-12-07T18:00:02Z');
    expect(resolved()).toHaveLength(1);
    expect(resolved()[0].eventKey).toBe(resolvedTwinEventKey(dead[0].eventKey));
    expect(resolved()[0].payload.resolves).toBe(dead[0].eventKey);
    const after = JSON.parse(h.state.get('pokeratlas_last_alert') as string);
    expect(after.was_alerting).toBe(false);
    expect(after.episode_key_ms).toBeNull();
    expect(after.firing_alerts).toEqual([]);
  });

  it('a later outage gets its own key, and never reuses an earlier one', async () => {
    h.lastScrape.at = new Date('2026-12-07T09:07:00Z');
    await checkAt('2026-12-07T12:00:02Z');
    await checkAt('2026-12-07T14:00:02Z');
    h.lastScrape.at = new Date('2026-12-07T15:55:00Z');
    await checkAt('2026-12-07T16:00:02Z');
    const first = firing('ScraperDead')[0].eventKey;

    h.lastScrape.at = new Date('2026-12-08T01:00:00Z');
    await checkAt('2026-12-08T04:00:02Z');
    await checkAt('2026-12-08T06:00:02Z');
    h.lastScrape.at = new Date('2026-12-08T07:58:00Z');
    await checkAt('2026-12-08T08:00:02Z');

    h.lastScrape.at = new Date('2026-12-08T09:00:00Z');
    await checkAt('2026-12-08T12:00:02Z');

    const keys = firing('ScraperDead').map((r) => r.eventKey);
    expect(keys).toHaveLength(5);
    expect(new Set(keys).size).toBe(3);
    expect(keys[0]).toBe(first);
    expect(keys[1]).toBe(first);
    expect(keys[2]).toBe(keys[3]);
    expect(keys[2]).not.toBe(first);
    expect(keys[4]).not.toBe(first);
    expect(keys[4]).not.toBe(keys[2]);
    expect(resolved()).toHaveLength(2);
  });

  it('stale then dead is one row each, and recovery clears both', async () => {
    h.lastScrape.at = new Date('2026-12-07T09:07:00Z');
    await checkAt('2026-12-07T10:00:02Z'); // 53 minutes: STALE
    await checkAt('2026-12-07T12:00:02Z'); // DEAD
    await checkAt('2026-12-07T14:00:02Z'); // DEAD again
    expect(firing('ScraperStale')).toHaveLength(1);
    expect(new Set(firing('ScraperDead').map((r) => r.eventKey)).size).toBe(1);
    expect(firing('ScraperDead')[0].eventKey).not.toBe(firing('ScraperStale')[0].eventKey);

    h.lastScrape.at = new Date('2026-12-07T15:58:00Z');
    await checkAt('2026-12-07T16:00:02Z');
    expect(resolved().map((r) => r.payload.resolves).sort()).toEqual(
      [firing('ScraperStale')[0].eventKey, firing('ScraperDead')[0].eventKey].sort(),
    );
  });

  it('a retried first alert whose state write was lost reuses the same key', async () => {
    h.lastScrape.at = new Date('2026-12-07T09:07:00Z');
    await checkAt('2026-12-07T12:00:02Z');
    const first = firing('ScraperDead')[0].eventKey;
    // The inbox row was written but the state row was not: the retry reads
    // the same healthy-looking state.
    h.state.delete('pokeratlas_last_alert');
    await checkAt('2026-12-07T12:00:40Z');
    expect(firing('ScraperDead')[1].eventKey).toBe(first);
  });

  it('an outage already alerting at deploy keeps one key from its next alert on', () => {
    const legacy = { last_alert_ms: 1796659202674, was_alerting: true };
    expect(firingEpisodeKeyMs(legacy)).toBe(1796659202674);
    expect(firingEpisodeKeyMs({ ...legacy, last_alert_ms: 1796666400000, episode_key_ms: 1796659202674 })).toBe(
      1796659202674,
    );
    expect(firingEpisodeKeyMs({ last_alert_ms: 0, was_alerting: false })).toBe(0);
    expect(firingEpisodeKeyMs({ last_alert_ms: 42, was_alerting: false, episode_key_ms: 7 })).toBe(42);
    expect(firingEpisodeKeyMs({ last_alert_ms: 42, was_alerting: true, episode_key_ms: 0 })).toBe(0);
  });
});
