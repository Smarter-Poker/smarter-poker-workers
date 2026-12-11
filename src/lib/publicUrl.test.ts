import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { isPrivateAddress, publicFetch, publicUrlRefusal, RefusedUrlError } from './publicUrl.js';

const publicDns = async () => ['93.184.216.34'];

describe('isPrivateAddress', () => {
  it.each([
    '127.0.0.1', '10.0.0.3', '172.17.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '255.255.255.255', '::1', '::', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', '64:ff9b::a9fe:a9fe',
    '2002:7f00:1::', 'fd00::1', 'fe80::1', 'ff02::1', 'not-an-ip',
  ])('refuses %s', (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });

  it.each(['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111', '::ffff:5db8:d822'])('allows %s', (address) => {
    expect(isPrivateAddress(address)).toBe(false);
  });
});

describe('publicUrlRefusal', () => {
  it.each([
    ['http://169.254.169.254/hetzner/v1/metadata', 'private_address'],
    ['http://[::ffff:127.0.0.1]/', 'private_address'],
    ['http://127.1/', 'private_address'],
    ['http://2130706433/', 'private_address'],
    ['http://localhost/', 'private_host'],
    ['http://workers/', 'private_host'],
    ['file:///etc/passwd', 'scheme'],
    ['https://user:pw@example.com/', 'credentials'],
    ['https://example.com:8081/', 'port'],
  ])('refuses %s', async (url, reason) => {
    expect(await publicUrlRefusal(url, publicDns)).toBe(reason);
  });

  it('refuses a public-looking name that resolves to a private address', async () => {
    expect(await publicUrlRefusal('https://rebind.example.com/', async () => ['93.184.216.34', '10.0.0.3'])).toBe('private_address');
  });

  it('allows a public name', async () => {
    expect(await publicUrlRefusal('https://www.pokernews.com/rss.php', publicDns)).toBeNull();
  });
});

describe('publicFetch', () => {
  it('re-checks every redirect hop and refuses a redirect into the private network', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'http://10.0.0.3:8081/cron/hard-stop' } }));
    await expect(publicFetch('https://feed.example.com/item', {}, { resolve: publicDns, fetchImpl: fetchImpl as unknown as typeof fetch }))
      .rejects.toBeInstanceOf(RefusedUrlError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].redirect).toBe('manual');
  });

  it('follows a public redirect to the final response', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: '/moved' } }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    const res = await publicFetch('https://feed.example.com/item', {}, { resolve: publicDns, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await res.text()).toBe('ok');
    expect(fetchImpl.mock.calls[1]?.[0]).toBe('https://feed.example.com/moved');
  });

  it('never fetches a refused first URL', async () => {
    const fetchImpl = vi.fn();
    await expect(publicFetch('http://169.254.169.254/', {}, { resolve: publicDns, fetchImpl: fetchImpl as unknown as typeof fetch }))
      .rejects.toBeInstanceOf(RefusedUrlError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('scrapers that fetch URLs they did not write go through the guard', () => {
  const guarded: Array<[string, RegExp]> = [
    ['src/routes/news-scraper.ts', /publicFetch\(url,/],
    ['src/routes/venue-tournaments.ts', /publicFetch\(url,/],
    ['src/routes/scrape-charity-schedules.ts', /publicFetch\(url,/],
    ['src/routes/tour-schedule-scraper.ts', /publicFetch\(url,/],
    ['src/routes/content-health-check.ts', /publicFetch\(url,/],
    ['src/lib/tourHtmlExtractor.ts', /await assertPublicUrl\(url\)/],
    ['src/lib/tourPdfExtractor.ts', /await assertPublicUrl\(url\)/],
  ];
  it.each(guarded)('%s', (file, pattern) => {
    const source = readFileSync(file, 'utf8');
    expect(source).toMatch(pattern);
    expect(source).not.toMatch(/redirect:\s*'follow'/);
  });
});
