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

const SITE = 'https://smarter.poker';
const ARCHIVE = '/hub/news/archive';
export const READER_ALERT_SOURCE = 'image-health-sweep';
export const READER_ALERT_NAME = 'NewsPicturesNotLoading';
const CONCURRENCY = 6;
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
  const response = await fetch(`${SITE}${path}`, { signal: AbortSignal.timeout(15_000) });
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
        const response = await fetch(`${SITE}${address}`, { signal: AbortSignal.timeout(20_000) });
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
