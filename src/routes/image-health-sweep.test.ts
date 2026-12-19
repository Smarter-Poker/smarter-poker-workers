import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const OWN = 'https://kuklfnapbkmacvwxktbh.supabase.co/storage/v1/object/public';

const db = vi.hoisted(() => ({
  tables: {} as Record<string, Array<Record<string, unknown>>>,
  writes: [] as Array<{ table: string; patch: Record<string, unknown>; filters: Array<[string, unknown]> }>,
  liveObjects: new Set<string>(),
}));

vi.mock('node:dns/promises', () => ({ lookup: vi.fn(async () => [{ address: '104.18.1.1', family: 4 }]) }));

vi.mock('../lib/supabase.js', () => ({
  getSupabase: () => ({
    storage: {
      from: () => ({
        getPublicUrl: (path: string) => ({ data: { publicUrl: `${OWN}/images/${path}` } }),
        upload: async (path: string) => {
          db.liveObjects.add(`${OWN}/images/${path}`);
          return { error: null };
        },
      }),
    },
    from: (table: string) => {
      let patch: Record<string, unknown> | null = null;
      const filters: Array<[string, unknown]> = [];
      const excluded: string[] = [];
      const rows = () =>
        (db.tables[table] ?? []).filter((r) =>
          filters.every(([k, v]) => (Array.isArray(v) ? v.includes(r[k]) : r[k] === v))
            && excluded.every((part) => !String(r.image_url).includes(part)),
        );
      const q: Record<string, unknown> = {
        select: () => q,
        order: () => q,
        limit: () => q,
        in: (k: string, v: unknown[]) => (filters.push([k, v]), q),
        eq: (k: string, v: unknown) => (filters.push([k, v]), q),
or: (filter: string) => {
          for (const m of filter.matchAll(/image_url\.not\.like\.\*([^*]+)\*/g)) excluded.push(m[1]!);
          return q;
        },
        update: (p: Record<string, unknown>) => ((patch = p), q),
        then: (resolve: (v: unknown) => unknown) => {
          if (patch) {
            db.writes.push({ table, patch, filters: [...filters] });
            for (const r of rows()) Object.assign(r, patch);
            return Promise.resolve({ data: [{ id: 'row' }], error: null }).then(resolve);
          }
          const found = rows().map((r) => ({ ...r }));
          return Promise.resolve({ data: found, count: found.length, error: null }).then(resolve);
        },
      };
      return q;
    },
  }),
}));

const reader = vi.hoisted(() => ({ healthy: true, reported: 0 }));
vi.mock('../lib/newsReaderCheck.js', () => ({
  checkNewsPicturesAsReader: async () => ({ pages: [], checked: 30, refused: 0, failed: reader.healthy ? 0 : 9, examples: [], healthy: reader.healthy }),
  reportReaderCheck: async () => { reader.reported += 1; },
}));

import {
  copyNewsBacklog,
  collectOwnUrls,
  DEADLINE_MS,
  DEADLINE_RESERVE_MS,
  imageHealthSweep,
  MAGAZINE_PLATE_URL,
  PER_RUN_BACKLOG_BATCH,
  PER_RUN_NEWS_BATCH,
  PROBE_TIMEOUT_MS,
  probeImage,
  replaceStrings,
  runImageHealthSweep,
  selectRotatingSlice,
} from './image-health-sweep.js';
import { isMirroredNewsImage } from '../lib/newsImageMirror.js';

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(200).fill(7)]);
const CP_IMG = 'https://www.cardplayer.com/wp-content/uploads/2026/12/Walsworth.jpeg';
const BLOCKED_IMG = 'https://www.cardplayer.com/wp-content/uploads/2026/12/blocked.jpeg';
const GONE_IMG = 'https://pub.example/gone.jpg';
const HTML_IMG = 'https://pub.example/page.jpg';
const PEXELS = 'https://images.pexels.com/photos/1/p.jpeg?w=600';
const OLD_IMG = 'https://pub.example/archived.jpg';
const STOCK_BEHIND_REAL = 'https://pub.example/story-real';
const LOST_COPY = `${OWN}/images/news-mirror/www.cardplayer.com/0000`;
const LIVE_VAULT = `${OWN}/magazine-assets/2026-12/live.webp`;
const GONE_VAULT = `${OWN}/magazine-assets/2026-12/gone.webp`;

function respond(body: BodyInit | null, status: number, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-04T08:20:00Z'));
  db.writes.length = 0;
  db.liveObjects = new Set([LIVE_VAULT]);
  db.tables = {
    poker_news: [
      { id: 'cp', title: 'Walsworth wins', image_url: CP_IMG, source_url: 'https://www.cardplayer.com/poker-news/1-a', is_archived: false, is_published: true },
      { id: 'blocked', title: 'Refused picture', image_url: BLOCKED_IMG, source_url: 'https://www.cardplayer.com/poker-news/2-b', is_archived: false, is_published: true },
      { id: 'gone', title: 'Gone picture', image_url: GONE_IMG, source_url: 'https://pub.example/story-3', is_archived: false, is_published: true },
      { id: 'html', title: 'HTML picture', image_url: HTML_IMG, source_url: 'https://pub.example/story-4', is_archived: false, is_published: true },
      { id: 'lost', title: 'Lost copy', image_url: LOST_COPY, source_url: 'https://pub.example/story-5', is_archived: false, is_published: true },
      { id: 'stock', title: 'Stock', image_url: PEXELS, source_url: 'https://pub.example/story-6', is_archived: false, is_published: true },
      { id: 'dead', title: 'Dead story', image_url: PEXELS, source_url: 'https://pub.example/removed', is_archived: false, is_published: true },
      { id: 'old', title: 'Archived story', image_url: OLD_IMG, source_url: 'https://pub.example/story-old', is_archived: true, is_published: true },
      { id: 'real', title: 'Stock over a real picture', image_url: PEXELS, source_url: STOCK_BEHIND_REAL, is_archived: true, is_published: true },
      { id: 'none', title: 'New casino bill', image_url: null, source_url: 'https://pub.example/story-none', is_archived: true, is_published: true },
      { id: 'moved', title: 'Picture replaced', image_url: GONE_IMG, source_url: STOCK_BEHIND_REAL, is_archived: true, is_published: true },
      { id: 'hidden', title: 'Unpublished', image_url: OLD_IMG, source_url: 'https://pub.example/story-hidden', is_archived: true, is_published: false },
    ],
    magazine_issues: [
      { id: 'nov', issue_period: '2026-11', status: 'published', cover_image_url: LIVE_VAULT, manifest_json: { pages: [{ image: LIVE_VAULT }, { rows: [{ img: GONE_VAULT }] }] } },
    ],
    magazine_vault_items: [
      { id: 'v-live', issue_period: '2026-12', vaulted_image_url: LIVE_VAULT, canonical_url: 'https://pub.example/story-3', is_excluded: false },
      { id: 'v-gone', issue_period: '2026-12', vaulted_image_url: GONE_VAULT, canonical_url: 'https://pub.example/removed', is_excluded: false },
      { id: 'v-printed', issue_period: '2026-11', vaulted_image_url: LIVE_VAULT, canonical_url: 'https://pub.example/removed', is_excluded: false },
      { id: 'v-plate', issue_period: '2026-12', vaulted_image_url: MAGAZINE_PLATE_URL, canonical_url: null, is_excluded: false },
    ],
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'HEAD') return respond(null, db.liveObjects.has(url) ? 200 : 404);
    if (url === CP_IMG) return respond(JPEG, 200, { 'content-type': 'image/jpeg' });
    if (url === BLOCKED_IMG) return respond('<html>challenge</html>', 403, { 'content-type': 'text/html' });
    if (url.includes('/photos/3279691/')) return respond('', 404); // Pexels deleted it
    if (url === OLD_IMG || url.startsWith('https://images.pexels.com/')) return respond(JPEG, 200, { 'content-type': 'image/jpeg' });
    if (url === STOCK_BEHIND_REAL) return respond(`<meta property="og:image" content="${CP_IMG}">`, 200, { 'content-type': 'text/html' });
    if (url === GONE_IMG || url.endsWith('/removed')) return respond('', 404);
    if (url === HTML_IMG) return respond('<html></html>', 200, { 'content-type': 'text/html' });
    if (url.includes('cardplayer.com/poker-news')) return respond('', 403);
    return respond('<html>story</html>', 200, { 'content-type': 'text/html' });
  }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function newsImageWrite(id: string) {
  return db.writes.find((w) => w.table === 'poker_news' && w.patch.image_url && w.filters.some(([k, v]) => k === 'id' && v === id));
}

describe('nightly image and link sweep', () => {
  it('copies working publisher pictures to our storage and updates the feed post too', async () => {
    const report = await runImageHealthSweep();
    const write = newsImageWrite('cp');
    expect(isMirroredNewsImage(write?.patch.image_url as string)).toBe(true);
    const feed = db.writes.find((w) => w.table === 'social_posts');
    expect(feed?.patch).toEqual({ media_urls: [write?.patch.image_url] });
    expect(feed?.filters).toContainEqual(['metadata->>article_url', 'https://www.cardplayer.com/poker-news/1-a']);
    expect(report.news.mirrored).toBe(4); // cp, stock, old, real
  });

  it('also updates social_posts linked directly by poker_news.social_post_id', async () => {
    db.tables.poker_news = [
      { id: 'sitbon', title: 'Sitbon wins', image_url: CP_IMG, source_url: 'https://www.pokernews.com/news/sitbon.htm', social_post_id: 'sys-post-1', is_archived: false, is_published: true },
    ];
    await runImageHealthSweep();
    const write = newsImageWrite('sitbon');
    const byId = db.writes.find((w) => w.table === 'social_posts' && w.filters.some(([k, v]) => k === 'id' && v === 'sys-post-1'));
    expect(byId?.patch).toEqual({ media_urls: [write?.patch.image_url] });
  });

  it('copies the pictures of archived stories, which the page still shows', async () => {
    const report = await runImageHealthSweep();
    expect(isMirroredNewsImage(newsImageWrite('old')?.patch.image_url as string)).toBe(true);
    expect(newsImageWrite('hidden')).toBeUndefined();
    expect(report.news.backlogLeft).toBe(1); // only the one its publisher refuses
  });

  it('finds the real picture for a story whose old one is gone, and survives a deleted stock photo', async () => {
    await runImageHealthSweep();
    expect(newsImageWrite('moved')?.patch.image_url).toContain('/news-mirror/www.cardplayer.com/');
    // "casino" and "bill" both suggest the deleted photo, so another is used.
    expect(newsImageWrite('none')?.patch.image_url).toContain('/news-mirror/images.pexels.com/');
  });

  it('lets the scraper take a short turn at the same backlog', async () => {
    const turn = await copyNewsBacklog(60_000);
    expect(isMirroredNewsImage(newsImageWrite('old')?.patch.image_url as string)).toBe(true);
    expect(turn.errors).toEqual([]);
    db.writes.length = 0;
    expect((await copyNewsBacklog(-1)).checked).toBe(0); // out of time: touches nothing
    expect(db.writes).toEqual([]);
  });

  it('ends with a check of the live page, and reports a bad one as an error', async () => {
    reader.reported = 0;
    expect((await runImageHealthSweep()).errors).toEqual([]);
    reader.healthy = false;
    expect((await runImageHealthSweep()).errors).toEqual(['reader check: 9/30 pictures did not load']);
    reader.healthy = true;
    expect(reader.reported).toBe(2);
  });

  it('leaves no published story on a stock address, and prefers the real picture', async () => {
    await runImageHealthSweep();
    expect(newsImageWrite('stock')?.patch.image_url).toContain('/news-mirror/images.pexels.com/');
    expect(newsImageWrite('real')?.patch.image_url).toContain('/news-mirror/www.cardplayer.com/');
  });

  it('replaces a definitely broken picture with a placeholder, never leaving it broken', async () => {
    await runImageHealthSweep();
    for (const id of ['gone', 'html', 'lost']) {
      expect(newsImageWrite(id)?.patch.image_url).toContain('/news-mirror/images.pexels.com/');
    }
  });

  it('leaves a picture the publisher only refused as it is, since a refusal proves nothing', async () => {
    const report = await runImageHealthSweep();
    expect(newsImageWrite('blocked')).toBeUndefined();
    expect(report.news.inconclusive).toBe(2); // live pass and backlog both tried it
  });

  it('stops showing a news story whose page is gone', async () => {
    const report = await runImageHealthSweep();
    expect(db.writes).toContainEqual({ table: 'poker_news', patch: { is_published: false }, filters: [['id', 'dead']] });
    expect(report.news.deadLinks).toBe(1);
  });

  it('swaps a missing vaulted picture for the plate and excludes dead links only from the open issue', async () => {
    const report = await runImageHealthSweep();
    expect(db.writes).toContainEqual({ table: 'magazine_vault_items', patch: { vaulted_image_url: MAGAZINE_PLATE_URL }, filters: [['id', 'v-gone']] });
    expect(db.writes).toContainEqual({ table: 'magazine_vault_items', patch: { is_excluded: true }, filters: [['id', 'v-gone']] });
    expect(db.writes.some((w) => w.filters.some(([, v]) => v === 'v-printed'))).toBe(false);
    expect(db.writes.some((w) => w.filters.some(([, v]) => v === 'v-live'))).toBe(false);
    expect(report.magazine.vaultPlates).toBe(1);
    expect(report.magazine.vaultDeadLinks).toBe(1);
  });

  it('swaps only the broken pictures on the published issue pages', async () => {
    const report = await runImageHealthSweep();
    const write = db.writes.find((w) => w.table === 'magazine_issues');
    expect(write?.patch).toEqual({
      manifest_json: { pages: [{ image: LIVE_VAULT }, { rows: [{ img: MAGAZINE_PLATE_URL }] }] },
    });
    expect(report.magazine.manifestImagesReplaced).toBe(1);
  });

  it('judges pictures by what answers', async () => {
    expect(await probeImage(null)).toBe('dead');
    expect(await probeImage('not a url')).toBe('dead');
    expect(await probeImage(GONE_IMG)).toBe('dead');
    expect(await probeImage(HTML_IMG)).toBe('dead');
    expect(await probeImage(BLOCKED_IMG)).toBe('unknown');
    expect(await probeImage(CP_IMG)).toBe('image');
  });

  it('walks and rewrites nested manifests without touching other strings', () => {
    const urls = new Set<string>();
    collectOwnUrls({ a: [LIVE_VAULT, 'text', { b: GONE_VAULT }], c: 'https://elsewhere.example/x.jpg' }, urls);
    expect([...urls]).toEqual([LIVE_VAULT, GONE_VAULT]);
    expect(replaceStrings({ a: [GONE_VAULT, 'keep'] }, new Set([GONE_VAULT]), 'P')).toEqual({ a: ['P', 'keep'] });
  });
});

describe('image sweep source contract', () => {
  it('is served by the worker and scheduled through Open Claw, not a Vercel cron', () => {
    const index = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
    expect(index).toContain("app.post('/cron/image-health-sweep', imageHealthSweep)");
    const src = readFileSync(new URL('./image-health-sweep.ts', import.meta.url), 'utf8');
    // A refusal is never treated as broken: only 404/410, HTML-for-a-picture,
    // a malformed address or a missing copy of ours earns a placeholder.
    expect(src).toMatch(/response\.status === 404 \|\| response\.status === 410/);
    expect(src).not.toMatch(/status === 403[^\n]*'dead'/);
  });

  it('pins <=25s wall-clock budget, <=4s per-URL probe timeout, rotating batch slices, and budget_hit receipt', async () => {
    expect(DEADLINE_MS).toBeLessThanOrEqual(25_000);
    expect(DEADLINE_RESERVE_MS).toBeGreaterThanOrEqual(2_000);
    expect(PROBE_TIMEOUT_MS).toBeLessThanOrEqual(4_000);
    expect(PER_RUN_NEWS_BATCH).toBeLessThanOrEqual(60);
    expect(PER_RUN_BACKLOG_BATCH).toBeLessThanOrEqual(60);

    // Deterministic rotating slice visits every item across consecutive slots.
    const hundred = Array.from({ length: 95 }, (_, idx) => `img-${idx}`);
    const visited = new Set<string>();
    for (let slot = 0; slot < 3; slot++) {
      const slice = selectRotatingSlice(hundred, 40, slot);
      expect(slice.length).toBeLessThanOrEqual(40);
      for (const id of slice) visited.add(id);
    }
    expect(visited.size).toBe(95);
    expect(selectRotatingSlice(hundred, 40, 3)).toEqual(selectRotatingSlice(hundred, 40, 0));

    // Route response reports checked_count, budget_hit, duration_ms, and deadline_ms.
    let captured: Record<string, unknown> = {};
    await imageHealthSweep({
      json: (body: Record<string, unknown>) => {
        captured = body;
        return body;
      },
    } as never);
    expect(captured).toMatchObject({
      success: true,
      budget_hit: false,
      deadline_ms: DEADLINE_MS,
    });
    expect(Number(captured.checked_count)).toBeGreaterThan(0);
    expect(typeof captured.duration_ms).toBe('number');

    // Tight/expired budget marks budget_hit: true without throwing.
    const tightReport = await runImageHealthSweep(0, 0);
    expect(tightReport.budget_hit).toBe(true);
    expect(tightReport.stoppedEarly).toBe(true);
  });
});
