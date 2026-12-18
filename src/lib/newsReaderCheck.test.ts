import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ fired: [] as Array<Record<string, unknown>>, resolved: 0 }));
vi.mock('./operationalAlerts.js', () => ({
  operationalEventKey: (...parts: unknown[]) => parts.join('|'),
  recordOperationalAlert: vi.fn(async (event: Record<string, unknown>) => (calls.fired.push(event), '1')),
}));
vi.mock('./operationalAlertResolution.js', () => ({
  resolveOpenOperationalAlerts: vi.fn(async () => { calls.resolved += 1; return {}; }),
}));

import { checkNewsPicturesAsReader, newsPictureAddresses, reportReaderCheck } from './newsReaderCheck.js';

const img = (n: string) => `<img alt="x" src="/api/news/image?u=https%3A%2F%2Fpnimg.net%2F${n}.jpg&amp;w=640" width="320">`;
const many = (tag: string, count: number) => Array.from({ length: count }, (_, i) => img(`${tag}${i}`)).join('');
let answer: (url: string) => Response;

beforeEach(() => {
  calls.fired.length = 0;
  calls.resolved = 0;
  answer = () => new Response('p', { headers: { 'content-type': 'image/webp' } });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/hub/news/archive')) return new Response(`${many('new', 8)}<a href="/hub/news/archive/2">2</a><a href="/hub/news/archive/9">9</a>`);
    if (/\/archive\/\d+$/.test(url)) return new Response(many(url.split('/').pop()!, 8));
    return answer(url);
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe('news pictures, checked as a reader', () => {
  it('reads the exact addresses out of the page', () => {
    expect(newsPictureAddresses(`${img('a')}<img src="/logo.png"><img src="/api/news/email-image?fallback=1">
      <img src="/_next/image?url=https%3A%2F%2Fx.supabase.co%2Fimages%2Fnews-mirror%2Fa&amp;w=640&amp;q=75">`)).toEqual([
      '/api/news/image?u=https%3A%2F%2Fpnimg.net%2Fa.jpg&w=640',
      '/_next/image?url=https%3A%2F%2Fx.supabase.co%2Fimages%2Fnews-mirror%2Fa&w=640&q=75',
    ]);
  });

  it('loads the newest, middle and oldest pages, and clears the alert when all is well', async () => {
    const check = await checkNewsPicturesAsReader();
    expect(check.pages).toEqual(['/hub/news/archive', '/hub/news/archive/5', '/hub/news/archive/9']);
    expect(check).toMatchObject({ checked: 24, failed: 0, refused: 0, healthy: true });
    await reportReaderCheck(check);
    expect(calls.fired).toHaveLength(0);
    expect(calls.resolved).toBe(1);
  });

  it('raises an alert when our own site refuses even one', async () => {
    for (const status of [403, 429]) {
      calls.fired.length = 0;
      answer = (url) => (url.includes('new3') ? new Response('{}', { status }) : new Response('p', { headers: { 'content-type': 'image/webp' } }));
      const check = await checkNewsPicturesAsReader();
      expect(check).toMatchObject({ refused: 1, healthy: false });
      await reportReaderCheck(check);
      expect(calls.fired[0]).toMatchObject({ alertname: 'NewsPicturesNotLoading', status: 'firing' });
    }
  });

  it('treats a web page in place of a picture as a failure', async () => {
    answer = () => new Response('<html>', { headers: { 'content-type': 'text/html' } });
    expect(await checkNewsPicturesAsReader()).toMatchObject({ failed: 24, healthy: false });
  });

  it('does not alert for one picture its publisher deleted, but does when pages show none', async () => {
    answer = (url) => (url.includes('new3') ? new Response('', { status: 404 }) : new Response('p', { headers: { 'content-type': 'image/webp' } }));
    expect((await checkNewsPicturesAsReader()).healthy).toBe(true);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>no pictures</html>')));
    expect((await checkNewsPicturesAsReader()).healthy).toBe(false);
  });
});
