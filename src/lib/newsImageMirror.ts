/**
 * Keeps a copy of a news story's picture on our own storage, so a page
 * never depends on the publisher answering at the moment someone looks.
 *
 * WHY (2026-12-03). CardPlayer serves its pictures from behind Cloudflare as
 * multi-megabyte originals (a 2560 px "scaled" JPEG is common). Every news
 * card asked /api/proxy to fetch that original from the publisher on view,
 * inside a 7 s timeout, from a server address Cloudflare challenges at will.
 * When it lost, the reader got a stock fallback or nothing, and 29% of
 * CardPlayer stories were saved with a stock picture outright because the
 * scraper never read the article's own og:image. A copy taken once, when the
 * story is pulled in, loads from our storage every time after.
 *
 * Every fetch here is bounded: https only, a public host (resolved addresses
 * are checked, so a private address is refused however it is spelled), at
 * most three redirects each re-checked, a size cap, a picture content type
 * and the picture's own magic bytes.
 */
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { getSupabase } from './supabase.js';
import { isPrivateAddress } from './publicUrl.js';

export const NEWS_MIRROR_BUCKET = 'images';
export const NEWS_MIRROR_PREFIX = 'news-mirror';
/** The bucket's own limit. Publishers do post 12 MB originals; the page serves a small version. */
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

type Kind = { ext: string; contentType: string };


/** The picture format its first bytes declare, or null for anything else. */
export function sniffImage(bytes: Uint8Array): Kind | null {
  const b = bytes;
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: 'jpg', contentType: 'image/jpeg' };
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { ext: 'png', contentType: 'image/png' };
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return { ext: 'gif', contentType: 'image/gif' };
  const ascii = (from: number, to: number) => String.fromCharCode(...b.slice(from, to));
  if (b.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return { ext: 'webp', contentType: 'image/webp' };
  if (b.length >= 12 && ascii(4, 8) === 'ftyp' && /^(avif|avis)$/.test(ascii(8, 12))) return { ext: 'avif', contentType: 'image/avif' };
  return null;
}

/** True for an https URL on a named public host, with no port or credentials. */
export async function isPublicHttpsUrl(raw: string): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return false;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) || host === 'localhost' || !host.includes('.')) return false;
  try {
    const addresses = await lookup(host, { all: true });
    return addresses.length > 0 && addresses.every((a) => !isPrivateAddress(a.address));
  } catch {
    return false;
  }
}

/**
 * GET with each redirect hop re-checked. Returns the final response, or null
 * when any hop is refused or the request fails.
 */
export async function guardedFetch(
  raw: string,
  headers: Record<string, string>,
  timeoutMs = FETCH_TIMEOUT_MS,
): Promise<Response | null> {
  let current = raw;
  const signal = AbortSignal.timeout(timeoutMs);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!(await isPublicHttpsUrl(current))) return null;
    let response: Response;
    try {
      response = await fetch(current, { headers, redirect: 'manual', signal });
    } catch {
      return null;
    }
    if (response.status >= 300 && response.status < 400) {
      const next = response.headers.get('location');
      await response.body?.cancel().catch(() => undefined);
      if (!next) return null;
      try {
        current = new URL(next, current).href;
      } catch {
        return null;
      }
      continue;
    }
    return response;
  }
  return null;
}

async function readCapped(response: Response, cap: number): Promise<Uint8Array | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    bytes += part.value.byteLength;
    if (bytes > cap) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks, bytes);
}

/** Where the copy of `imageUrl` lives in the bucket. */
export function mirrorPathStem(imageUrl: string): string {
  const host = new URL(imageUrl).hostname.toLowerCase().replace(/[^a-z0-9.-]/g, '');
  const digest = createHash('sha256').update(imageUrl).digest('hex').slice(0, 32);
  return `${NEWS_MIRROR_PREFIX}/${host}/${digest}`;
}

/** True when the URL is already a copy on our own storage. */
export function isMirroredNewsImage(url: string | null | undefined): boolean {
  return typeof url === 'string'
    && url.includes(`/storage/v1/object/public/${NEWS_MIRROR_BUCKET}/${NEWS_MIRROR_PREFIX}/`);
}

/** True for a picture taken down on request. Such a story is never repaired: its article still offers the original. */
export function isRemovedNewsImage(url: string | null | undefined): boolean {
  return isMirroredNewsImage(url) && /[?&]removed=1\b/.test(url!);
}

/** True when the URL is any object on our own Supabase storage. */
export function isOwnStorageUrl(url: string | null | undefined): boolean {
  return typeof url === 'string' && /^https:\/\/[a-z0-9]+\.supabase\.co\/storage\/v1\/object\/public\//i.test(url);
}

/**
 * Copies a publisher picture to our storage and returns the copy's public
 * URL, or null when the picture cannot be fetched or is not a picture. An
 * existing copy is reused without fetching the publisher again.
 */
export async function mirrorNewsImage(
  imageUrl: string | null | undefined,
  options: { referer?: string; timeoutMs?: number } = {},
): Promise<string | null> {
  if (!imageUrl || isMirroredNewsImage(imageUrl)) return imageUrl || null;
  const absolute = imageUrl.startsWith('//') ? `https:${imageUrl}` : imageUrl;
  if (!(await isPublicHttpsUrl(absolute))) return null;

  const supabase = getSupabase();
  // One path per source picture, no extension: the stored content type tells
  // the browser what it is, and a later run can see the copy already exists.
  const path = mirrorPathStem(absolute);
  const bucket = supabase.storage.from(NEWS_MIRROR_BUCKET);
  const publicUrl = bucket.getPublicUrl(path).data.publicUrl;
  if (await ownObjectExists(publicUrl, options.timeoutMs)) return publicUrl;

  const response = await guardedFetch(
    absolute,
    {
      'User-Agent': BROWSER_UA,
      Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      ...(options.referer ? { Referer: options.referer } : {}),
    },
    options.timeoutMs ?? FETCH_TIMEOUT_MS,
  );
  if (!response || !response.ok) {
    await response?.body?.cancel().catch(() => undefined);
    return null;
  }
  const declared = response.headers.get('content-type') ?? '';
  if (declared && !/^image\//i.test(declared) && !/octet-stream/i.test(declared)) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  const bytes = await readCapped(response, MAX_IMAGE_BYTES);
  if (!bytes || bytes.byteLength < 64) return null;
  const kind = sniffImage(bytes);
  if (!kind) return null;

  const { error } = await bucket.upload(path, bytes, {
    contentType: kind.contentType,
    cacheControl: '31536000',
    // Never replace what is already there. A picture taken down on request has
    // our own artwork at its path (World Hub: /api/news/remove-picture), and
    // the check above can miss it when storage answers slowly.
    upsert: false,
  });
  if (error) {
    if (/already exists|duplicate/i.test(error.message)) return publicUrl;
    console.warn(`[news-image-mirror] upload failed: ${error.message}`);
    return null;
  }
  return publicUrl;
}

/** True when a public object on our own storage answers 200. */
export async function ownObjectExists(publicUrl: string, timeoutMs = 4_000): Promise<boolean> {
  if (!isOwnStorageUrl(publicUrl)) return false;
  try {
    const response = await fetch(publicUrl, { method: 'HEAD', signal: AbortSignal.timeout(timeoutMs) });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * What a link answers: 'ok', 'dead' (404 or 410, the page is gone), or
 * 'unknown' (blocked, slow or failing, which proves nothing).
 */
export async function probeLink(url: string, timeoutMs = 4_000): Promise<'ok' | 'dead' | 'unknown'> {
  const response = await guardedFetch(url, { 'User-Agent': BROWSER_UA, Accept: '*/*' }, timeoutMs);
  if (!response) return 'unknown';
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 404 || response.status === 410) return 'dead';
  return response.ok ? 'ok' : 'unknown';
}
