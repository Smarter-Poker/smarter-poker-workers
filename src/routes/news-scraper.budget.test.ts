import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'hono';

vi.mock('node:dns/promises', () => ({
  lookup: async () => [{ address: '93.184.216.34', family: 4 }],
}));

const dbState = vi.hoisted(() => ({
  upserted: [] as Array<Record<string, unknown>>,
}));

vi.mock('../lib/supabase.js', () => ({
  getSupabase: () => ({
    from: (table: string) => {
      const q: Record<string, unknown> = {
        select: () => q,
        eq: () => q,
        lt: () => q,
        like: () => q,
        order: () => q,
        range: () => Promise.resolve({ data: [], error: null }),
        maybeSingle: async () =>
          table === 'profiles'
            ? { data: { id: '2d1cd6c3-5700-4af9-a271-d4863fdab20d', username: 'SmarterNews' }, error: null }
            : { data: null, error: null },
        insert: async () => ({ error: null }),
        update: () => q,
        upsert: (payload: Record<string, unknown>) => {
          dbState.upserted.push(payload);
          return {
            select: async () => ({ data: [{ id: `saved-${dbState.upserted.length}` }], error: null }),
          };
        },
        then: (resolve: (v: unknown) => unknown) =>
          Promise.resolve(resolve({ data: [], error: null })),
      };
      return q;
    },
  }),
}));

vi.mock('../lib/newsImageMirror.js', () => ({
  isMirroredNewsImage: (u: string) => u.includes('/news-mirror/'),
  mirrorNewsImage: async (u: string) =>
    `https://kuklfnapbkmacvwxktbh.supabase.co/storage/v1/object/public/images/news-mirror/test/${encodeURIComponent(u).slice(0, 16)}`,
}));

vi.mock('./image-health-sweep.js', () => ({
  copyNewsBacklog: async () => ({ checked: 4, left: 0, errors: [] }),
}));

vi.mock('../lib/newsSummaries.js', () => ({
  summariseRecentStories: async () => ({
    waiting: 0,
    written: 0,
    timed: 0,
    refused: 0,
    unreadable: 0,
    errors: [],
  }),
}));

vi.mock('../lib/newsQuietSources.js', () => ({
  checkQuietSources: async () => [],
}));

vi.mock('../lib/newsRecap.js', () => ({
  RECAP_MIN_MS: 48_000,
  RECAPS_PER_RUN: 3,
  writeNewsRecaps: async () => ({ tried: 0, written: 0, skipped: [], errors: [] }),
}));

vi.mock('../lib/newsReaderCheck.js', () => ({
  checkNewsStoriesAsReader: async () => ({ checked: 2, broken: [] }),
  reportStoryCheck: async () => undefined,
  reportAlertDelivery: async () => undefined,
}));

vi.mock('../lib/newsTopicSort.js', () => ({
  sortStoriesByTopic: async () => 0,
}));

import { DEADLINE_MS, newsScraper, SOURCE_FETCH_TIMEOUT_MS } from './news-scraper.js';

describe('/cron/news-scraper partial-progress and per-source timeout isolation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    dbState.upserted.length = 0;
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-test-token-value');

    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes('notify-new')) {
          return Promise.resolve(
            new Response(JSON.stringify({ pushed: 1, recipients: 3 }), { status: 200 }),
          );
        }
        // Simulate WSOP hanging until its per-request AbortSignal fires
        if (url.includes('wsop.com')) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          });
        }
        if (url.includes('pokerfuse.com')) {
          const html =
            '<a href="https://pokerfuse.com/latest-news/2026/12/online-poker-traffic-climbs/">Online Poker Traffic Climbs Across Regulated States</a>';
          return Promise.resolve(new Response(html, { status: 200 }));
        }
        return Promise.resolve(new Response('<html></html>', { status: 200 }));
      }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('aborts a hung publisher at SOURCE_FETCH_TIMEOUT_MS (<=8s) while saving fast sources within DEADLINE_MS (35s)', async () => {
    let captured: { body: Record<string, unknown>; status: number } = {
      body: {},
      status: 200,
    };
    const ctx = {
      json: (body: Record<string, unknown>, status?: number) => {
        captured = { body, status: status ?? 200 };
        return captured;
      },
    } as unknown as Context;

    const pending = newsScraper(ctx);
    // WSOP attempts primary + fallback UA fetches (2 x 6s + 1 x 7.5s <= 20s source phase),
    // well below DEADLINE_MS = 35_000.
    await vi.advanceTimersByTimeAsync(22_000);
    await pending;

    expect(captured.status).toBe(200);
    expect(captured.body).toMatchObject({
      success: true,
      deadline_ms: DEADLINE_MS,
    });
    expect(SOURCE_FETCH_TIMEOUT_MS).toBeLessThanOrEqual(8_000);
    expect(Number(captured.body.duration_ms)).toBeLessThan(DEADLINE_MS);

    const results = captured.body.results as {
      totalSaved: number;
      sources: Record<string, { found: number; saved: number }>;
    };
    expect(results.sources.Pokerfuse).toMatchObject({ found: 1, saved: 1 });
    expect(results.totalSaved).toBeGreaterThanOrEqual(1);
    expect(dbState.upserted.some((r) => r.source_name === 'Pokerfuse')).toBe(true);
  });
});
