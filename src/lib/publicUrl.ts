/**
 * Outbound fetches to addresses we did not write ourselves stay on the public
 * internet.
 *
 * WHY (2026-12-10 security review, lane W2-D). The scrapers fetch URLs that come
 * from places this service does not control: links inside RSS feeds and
 * sitemaps (news-scraper), PDF links found inside tour pages
 * (tour-schedule-scraper), and registry rows (poker_venues.scrape_url,
 * tour_schedule_sources, content_sources fallbacks). Every one of them followed
 * redirects blindly. A feed item, a page or a redirect pointing at
 * 169.254.169.254 (the Hetzner metadata service), 10.0.0.x (the private network
 * the Open Claw dispatcher and this VM share) or 127.0.0.1 would have been
 * fetched from inside the VM, and the scraped text written to public tables.
 *
 * The rule here: http or https only, no credentials in the URL, default ports
 * only, every address the host resolves to must be public, and every redirect
 * hop is checked again before it is followed.
 *
 * Known limit: the check resolves the name, then fetch resolves it again, so a
 * hostile DNS server could answer differently the second time (rebinding).
 * Closing that needs a pinned-address agent; this closes the direct, redirect
 * and literal-address forms, which are the ones a feed author can reach.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const DEFAULT_MAX_REDIRECTS = 5;

function ipv4Private(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a = 0, b = 0, c = 0] = parts;
  return a === 0 || a === 10 || a === 127
    || (a === 100 && b >= 64 && b <= 127) // carrier-grade NAT
    || (a === 169 && b === 254) // link local, cloud metadata
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 198 && (b === 18 || b === 19)) // benchmarking
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113)
    || a >= 224; // multicast, reserved, broadcast
}

/** Expands an IPv6 literal to eight 16-bit groups, or null when it is not one. */
function ipv6Groups(address: string): number[] | null {
  let s = address.toLowerCase().split('%')[0] ?? '';
  // A trailing dotted quad (::ffff:1.2.3.4) becomes two groups.
  const dotted = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const q = (dotted[2] ?? '').split('.').map(Number);
    if (q.length !== 4 || q.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    s = `${dotted[1]}${(((q[0] ?? 0) << 8) | (q[1] ?? 0)).toString(16)}:${(((q[2] ?? 0) << 8) | (q[3] ?? 0)).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  if (groups.length !== 8) return null;
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out.push(Number.parseInt(g, 16));
  }
  return out;
}

/** True for any address a scraper must never reach: loopback, private, link local, metadata, reserved. */
export function isPrivateAddress(address: string): boolean {
  const v = isIP(address);
  if (v === 4) return ipv4Private(address);
  if (v !== 6) return true; // not an address at all: refuse
  const g = ipv6Groups(address);
  if (!g) return true;
  const embedded4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  // ::ffff:a.b.c.d (mapped) and ::a.b.c.d (compatible) carry an IPv4 address.
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
    if (g[5] === 0 && (g[6] ?? 0) === 0 && (g[7] ?? 0) <= 1) return true; // :: and ::1
    return ipv4Private(embedded4(g[6] ?? 0, g[7] ?? 0));
  }
  // 64:ff9b::/96 NAT64 carries an IPv4 address too.
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
    return ipv4Private(embedded4(g[6] ?? 0, g[7] ?? 0));
  }
  // 2002::/16 6to4 carries an IPv4 address in groups 1 and 2.
  if (g[0] === 0x2002) return ipv4Private(embedded4(g[1] ?? 0, g[2] ?? 0));
  const first = g[0] ?? 0;
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
  if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 site local (deprecated)
  if ((first & 0xff00) === 0xff00) return true; // multicast
  if (first === 0x2001 && g[1] === 0x0db8) return true; // documentation
  return false;
}

export type Resolver = (host: string) => Promise<string[]>;

const systemResolver: Resolver = async (host) =>
  (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/**
 * Null when `raw` is a URL a scraper may fetch, otherwise the reason it may
 * not. Resolves the host and refuses it when ANY address is not public.
 */
export async function publicUrlRefusal(raw: string, resolve: Resolver = systemResolver): Promise<string | null> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'not_a_url';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'scheme';
  if (url.username || url.password) return 'credentials';
  if (url.port) return 'port';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host) return 'host';
  if (isIP(host)) return isPrivateAddress(host) ? 'private_address' : null;
  const lower = host.toLowerCase().replace(/\.$/, '');
  if (lower === 'localhost' || lower.endsWith('.localhost') || lower.endsWith('.internal') || lower.endsWith('.local') || !lower.includes('.')) {
    return 'private_host';
  }
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    return 'unresolvable';
  }
  if (addresses.length === 0) return 'unresolvable';
  return addresses.some((a) => isPrivateAddress(a)) ? 'private_address' : null;
}

export class RefusedUrlError extends Error {
  constructor(readonly url: string, readonly reason: string) {
    super(`refused non-public URL (${reason})`);
    this.name = 'RefusedUrlError';
  }
}

/** Throws RefusedUrlError when `raw` is not a public http(s) URL. */
export async function assertPublicUrl(raw: string, resolve?: Resolver): Promise<void> {
  const reason = await publicUrlRefusal(raw, resolve);
  if (reason) throw new RefusedUrlError(raw, reason);
}

export interface PublicFetchOptions {
  maxRedirects?: number;
  resolve?: Resolver;
  fetchImpl?: typeof fetch;
}

/**
 * fetch() for a URL this service did not write: every hop, the first and each
 * redirect, must pass assertPublicUrl. Behaves like `redirect: 'follow'`
 * otherwise. Throws RefusedUrlError for a refused hop.
 */
export async function publicFetch(
  raw: string,
  init: RequestInit = {},
  options: PublicFetchOptions = {},
): Promise<Response> {
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const doFetch = options.fetchImpl ?? fetch;
  let current = raw;
  let method = (init.method ?? 'GET').toUpperCase();
  let body = init.body;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    await assertPublicUrl(current, options.resolve);
    const response = await doFetch(current, { ...init, method, body, redirect: 'manual' });
    if (response.status < 300 || response.status >= 400 || response.status === 304) return response;
    const location = response.headers.get('location');
    if (!location) return response;
    await response.body?.cancel().catch(() => undefined);
    current = new URL(location, current).href;
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
      method = 'GET';
      body = undefined;
    }
  }
  throw new Error('Too many redirects');
}
