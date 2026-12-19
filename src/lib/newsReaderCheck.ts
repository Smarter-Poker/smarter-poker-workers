/**
 * Looks at the news pictures the way a reader does.
 *
 * WHY (2026-12-18). Every picture row was healthy and the copies existed, yet
 * readers saw placeholders: the site's own proxy was refusing them (a rate
 * limit, then a host list that left out hosts our stories use). Nothing that
 * reads the database can see that. This reads the published archive pages,
 * takes the exact addresses in their <img> tags, and loads each one. It never
 * builds an address itself, so it cannot drift from what the site does.
 */
import { operationalEventKey, recordOperationalAlert } from './operationalAlerts.js';
import { resolveOpenOperationalAlerts } from './operationalAlertResolution.js';
import { getSupabase } from './supabase.js';

const SITE = 'https://smarter.poker';
const ARCHIVE = '/hub/news/archive';
export const READER_ALERT_SOURCE = 'image-health-sweep';
export const READER_ALERT_NAME = 'NewsPicturesNotLoading';
const CONCURRENCY = 12;
const READER_PAGE_TIMEOUT_MS = 4_000;
const READER_IMAGE_TIMEOUT_MS = 4_000;
const READER_STORY_TIMEOUT_MS = 6_000;
const MIN_PICTURES = 10;
const MAX_FAILED_SHARE = 0.1;

export interface ReaderCheck {
  pages: string[];
  checked: number;
  /** Refused by our own site (403 or 429). Never normal. */
  refused: number;
  failed: number;
  examples: string[];
  healthy: boolean;
}

/** The news picture addresses in a page's <img> tags. */
export function newsPictureAddresses(html: string): string[] {
  const found = new Set<string>();
  for (const [tag] of html.matchAll(/<img\b[^>]*>/gi)) {
    const src = tag.match(/\ssrc="([^"]+)"/i)?.[1]?.replaceAll('&amp;', '&');
    if (src && (src.startsWith('/api/news/image?') || (src.startsWith('/_next/image?') && src.includes('news-mirror')))) {
      found.add(src);
    }
  }
  return [...found];
}

async function page(path: string): Promise<string> {
  const response = await fetch(`${SITE}${path}`, { signal: AbortSignal.timeout(READER_PAGE_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${path} answered ${response.status}`);
  return response.text();
}

/** Loads every picture on the newest, middle and oldest archive pages. */
export async function checkNewsPicturesAsReader(): Promise<ReaderCheck> {
  const first = await page(ARCHIVE);
  const last = Math.max(1, ...[...first.matchAll(/\/hub\/news\/archive\/(\d+)/g)].map((m) => Number(m[1])));
  const pages = [...new Set([1, Math.ceil(last / 2), last])].map((n) => (n === 1 ? ARCHIVE : `${ARCHIVE}/${n}`));
  const rest = await Promise.all(pages.slice(1).map(page));
  const addresses = [...new Set([first, ...rest].flatMap(newsPictureAddresses))];

  let refused = 0;
  let failed = 0;
  const examples: string[] = [];
  for (let i = 0; i < addresses.length; i += CONCURRENCY) {
    await Promise.all(addresses.slice(i, i + CONCURRENCY).map(async (address) => {
      let status = 0;
      let picture = false;
      try {
        const response = await fetch(`${SITE}${address}`, { signal: AbortSignal.timeout(READER_IMAGE_TIMEOUT_MS) });
        status = response.status;
        picture = response.ok && /^image\//i.test(response.headers.get('content-type') ?? '');
        await response.body?.cancel().catch(() => undefined);
      } catch { /* counted as failed below */ }
      if (picture) return;
      failed += 1;
      if (status === 403 || status === 429) refused += 1;
      if (examples.length < 5) examples.push(`${status} ${address}`);
    }));
  }
  return {
    pages,
    checked: addresses.length,
    refused,
    failed,
    examples,
    // A picture a publisher deleted fails on its own and is replaced by the
    // sweep. A refusal, or many failures together, is our fault.
    healthy: addresses.length >= MIN_PICTURES && refused === 0 && failed / addresses.length <= MAX_FAILED_SHARE,
  };
}

/** Files one Production Alert per day while broken, and clears it once healthy. */
export async function reportReaderCheck(check: ReaderCheck, now = new Date()): Promise<void> {
  if (check.healthy) {
    await resolveOpenOperationalAlerts({
      source: READER_ALERT_SOURCE,
      alertnames: [READER_ALERT_NAME],
      buildPayload: () => ({ summary: `News pictures load again: ${check.checked} checked` }),
    });
    return;
  }
  await recordOperationalAlert({
    source: READER_ALERT_SOURCE,
    eventKey: operationalEventKey(READER_ALERT_NAME, now.toISOString().slice(0, 10)),
    alertname: READER_ALERT_NAME,
    status: 'firing',
    severity: 'warning',
    payload: {
      summary: `${check.failed} of ${check.checked} news pictures do not load for readers (${check.refused} refused by our own site)`,
      ...check,
      runbook: 'World Hub: pages/api/news/image.js and newsImageUrl() in src/lib/security/imageHosts.js',
    },
  });
}

export const DELIVERY_ALERT_NAME = 'NewsAlertsNotSent';

/**
 * Files a Production Alert when the site would not take our "new stories" call, and clears it
 * once it does. The first live call was refused and only this job's own log said so, inside a
 * run marked successful (2026-12-18).
 */
export async function reportAlertDelivery(problem: string | null, now = new Date()): Promise<void> {
  if (!problem) {
    await resolveOpenOperationalAlerts({
      source: STORY_ALERT_SOURCE,
      alertnames: [DELIVERY_ALERT_NAME],
      buildPayload: () => ({ summary: 'The site accepts news alerts again' }),
    });
    return;
  }
  await recordOperationalAlert({
    source: STORY_ALERT_SOURCE,
    eventKey: operationalEventKey(DELIVERY_ALERT_NAME, now.toISOString().slice(0, 10)),
    alertname: DELIVERY_ALERT_NAME,
    status: 'firing',
    severity: 'warning',
    payload: {
      summary: `Followers are not being told about new stories: ${problem}`,
      runbook: 'World Hub: pages/api/news/notify-new.js and src/lib/server/databaseServiceAuthority.js; workers: sendNewsAlerts in src/routes/news-scraper.ts.',
    },
  });
}

export const STORY_ALERT_SOURCE = 'news-scraper';
export const STORY_ALERT_NAME = 'NewsStoriesNotOpening';

export interface StoryCheck {
  checked: number;
  /** Publishers whose newest story a visitor cannot open, with the reason. */
  broken: string[];
}

/**
 * Opens the newest story of every current publisher through the site's own
 * reader, from where the site runs (the United States). PokerStars Blog loaded
 * for this worker in Europe while its stories sent every US visitor to another
 * company's site, and nothing here could see it (2026-12-18).
 */
export async function checkNewsStoriesAsReader(now = Date.now()): Promise<StoryCheck> {
  const { data, error } = await getSupabase()
    .from('poker_news')
    .select('source_name, source_url')
    .eq('is_published', true)
    .gte('published_at', new Date(now - 3 * 24 * 60 * 60 * 1000).toISOString())
    .order('published_at', { ascending: false })
    .limit(200);
  if (error) throw new Error(`stories could not be read: ${error.message}`);
  const newest = new Map<string, string>();
  for (const row of (data ?? []) as Array<{ source_name: string; source_url: string }>) {
    if (/^https?:/i.test(row.source_url) && !newest.has(row.source_name)) newest.set(row.source_name, row.source_url);
  }
  const broken: string[] = [];
  await Promise.all([...newest].map(async ([name, url]) => {
    try {
      const response = await fetch(`${SITE}/api/proxy?url=${encodeURIComponent(url)}`, {
        signal: AbortSignal.timeout(READER_STORY_TIMEOUT_MS),
        headers: { Referer: `${SITE}/hub/article` },
      });
      await response.body?.cancel().catch(() => undefined);
      // The header is absent when the reader served its "blocked" page instead of the story.
      if (!response.ok || response.headers.get('x-proxy-success') !== 'true') broken.push(`${name}: ${response.status} ${url}`);
    } catch (err) {
      broken.push(`${name}: ${err instanceof Error ? err.name : 'error'} ${url}`);
    }
  }));
  return { checked: newest.size, broken };
}

/** One Production Alert per day while a publisher is broken; cleared once all open. */
export async function reportStoryCheck(check: StoryCheck, now = new Date()): Promise<void> {
  if (check.broken.length === 0) {
    await resolveOpenOperationalAlerts({
      source: STORY_ALERT_SOURCE,
      alertnames: [STORY_ALERT_NAME],
      buildPayload: () => ({ summary: `News stories open again: ${check.checked} publishers checked` }),
    });
    return;
  }
  await recordOperationalAlert({
    source: STORY_ALERT_SOURCE,
    eventKey: operationalEventKey(STORY_ALERT_NAME, now.toISOString().slice(0, 10)),
    alertname: STORY_ALERT_NAME,
    status: 'firing',
    severity: 'warning',
    payload: {
      summary: `The newest story from ${check.broken.length} of ${check.checked} news publishers does not open for readers`,
      ...check,
      runbook: 'World Hub: pages/api/proxy.js and src/lib/news/storyLinks.mjs. If the publisher blocks US visitors, remove it from NEWS_SOURCES in workers src/routes/news-scraper.ts.',
    },
  });
}
