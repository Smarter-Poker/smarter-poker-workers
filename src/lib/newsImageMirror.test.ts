import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({
  uploads: [] as Array<{ path: string; bytes: number; contentType: string }>,
  existing: new Set<string>(),
}));

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async (host: string) =>
    host === 'internal.example' ? [{ address: '10.0.0.3', family: 4 }] : [{ address: '104.18.1.1', family: 4 }],
  ),
}));

vi.mock('./supabase.js', () => ({
  getSupabase: () => ({
    storage: {
      from: () => ({
        getPublicUrl: (path: string) => ({
          data: { publicUrl: `https://kuklfnapbkmacvwxktbh.supabase.co/storage/v1/object/public/images/${path}` },
        }),
        upload: async (path: string, bytes: Uint8Array, opts: { contentType: string }) => {
          store.uploads.push({ path, bytes: bytes.byteLength, contentType: opts.contentType });
          return { error: null };
        },
      }),
    },
  }),
}));

import {
  isMirroredNewsImage,
  isPublicHttpsUrl,
  mirrorNewsImage,
  mirrorPathStem,
  probeLink,
  sniffImage,
} from './newsImageMirror.js';

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(200).fill(7)]);
const SRC = 'https://www.cardplayer.com/wp-content/uploads/2026/12/Walsworth.jpeg';

function respond(body: BodyInit | null, status: number, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers });
}

describe('news image mirror', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    store.uploads.length = 0;
    store.existing.clear();
    fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'HEAD') return respond(null, store.existing.has(url) ? 200 : 404);
      if (url === SRC) {
        const referer = (init?.headers as Record<string, string>)?.Referer;
        return referer === 'https://www.cardplayer.com/'
          ? respond(JPEG, 200, { 'content-type': 'image/jpeg' })
          : respond('<html>blocked</html>', 403, { 'content-type': 'text/html' });
      }
      if (url.endsWith('/redirect.jpg')) return respond(null, 302, { location: 'https://internal.example/x.jpg' });
      if (url.endsWith('/page.jpg')) return respond('<html>not a picture</html>', 200, { 'content-type': 'text/html' });
      if (url.endsWith('/gone')) return respond('', 404);
      return respond('', 500);
    });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('copies a publisher picture to our storage and returns the copy', async () => {
    const copy = await mirrorNewsImage(SRC, { referer: 'https://www.cardplayer.com/' });
    expect(copy).toBe(
      `https://kuklfnapbkmacvwxktbh.supabase.co/storage/v1/object/public/images/${mirrorPathStem(SRC)}`,
    );
    expect(isMirroredNewsImage(copy)).toBe(true);
    expect(store.uploads).toEqual([{ path: mirrorPathStem(SRC), bytes: JPEG.byteLength, contentType: 'image/jpeg' }]);
  });

  it('reuses an existing copy without asking the publisher again', async () => {
    const publicUrl = `https://kuklfnapbkmacvwxktbh.supabase.co/storage/v1/object/public/images/${mirrorPathStem(SRC)}`;
    store.existing.add(publicUrl);
    expect(await mirrorNewsImage(SRC, { referer: 'https://www.cardplayer.com/' })).toBe(publicUrl);
    expect(fetchMock.mock.calls.some(([u, i]) => u === SRC && i?.method !== 'HEAD')).toBe(false);
    expect(store.uploads).toHaveLength(0);
  });

  it('stores nothing for a refusal, an HTML page or a redirect to a private address', async () => {
    expect(await mirrorNewsImage(SRC)).toBeNull();
    expect(await mirrorNewsImage('https://pub.example/page.jpg')).toBeNull();
    expect(await mirrorNewsImage('https://pub.example/redirect.jpg')).toBeNull();
    expect(await mirrorNewsImage('http://pub.example/plain.jpg')).toBeNull();
    expect(store.uploads).toHaveLength(0);
  });

  it('refuses private, literal and non-https addresses', async () => {
    expect(await isPublicHttpsUrl('https://internal.example/a.jpg')).toBe(false);
    expect(await isPublicHttpsUrl('https://10.0.0.3/a.jpg')).toBe(false);
    expect(await isPublicHttpsUrl('https://localhost/a.jpg')).toBe(false);
    expect(await isPublicHttpsUrl('https://pub.example:8443/a.jpg')).toBe(false);
    expect(await isPublicHttpsUrl('https://pub.example/a.jpg')).toBe(true);
  });

  it('recognises pictures by their bytes, not their name', () => {
    expect(sniffImage(JPEG)?.contentType).toBe('image/jpeg');
    expect(sniffImage(new TextEncoder().encode('<html><body>hi</body></html>'))).toBeNull();
  });

  it('calls a link dead only when the page is gone', async () => {
    expect(await probeLink('https://pub.example/gone')).toBe('dead');
    expect(await probeLink(SRC)).toBe('unknown');
    expect(await probeLink('https://pub.example/error')).toBe('unknown');
  });
});
