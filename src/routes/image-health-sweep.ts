/**
 * GET/POST /cron/image-health-sweep
 *
 * Nightly (Open Claw, 08:20 UTC): finds broken pictures and dead links on
 * the news and magazine pages and fixes them before a reader meets them.
 *
 *   News (poker_news rows the news page shows, and the news poster's feed
 *   cards for those stories):
 *     - a picture still on the publisher is copied to our storage; the copy
 *       is what the card and the feed post then load;
 *     - a picture that is definitely broken (404/410, an HTML page where a
 *       picture should be, an empty or malformed address, or a missing copy
 *       of ours) is replaced with a clean stock placeholder;
 *     - a picture the publisher only refused or answered slowly is left as
 *       it is: that proves nothing, and the page's own proxy may still load
 *       it;
 *     - a story whose link is gone (404/410) stops showing.
 *
 *   Archived stories are still published: the news page shows them when a
 *   reader scrolls, searches or picks a source. Whatever time is left after
 *   the live feed and the magazine goes to copying their pictures too, newest
 *   first, until none depends on a publisher (reported as `backlogLeft`).
 *   Until 2026-12-18 this job read only unarchived rows, so about 3,100
 *   pictures were never copied.
 *
 *   A placeholder is copied to our storage like any other picture, so it can
 *   never be refused by a host list on the page that shows it.
 *
 *   Magazine (vault items of the open issue and the latest published one,
 *   and the published issue's pages):
 *     - a vaulted picture of ours that no longer answers is swapped for the
 *       magazine's own plate, which also makes the next harvest re-vault it
 *       from the source;
 *     - in the open (unpublished) issue, a story whose link is gone is
 *       excluded from the draft. A published issue's stories stay as
 *       printed; only its broken pictures are swapped.
 *
 *   Last, it loads the pictures on the live archive pages as a reader would
 *   (src/lib/newsReaderCheck.ts) and files a Production Alert if our own site
 *   is refusing them.
 *
 * Bounded: at most SWEEP_BUDGET_MS of work, a few fetches in flight at once,
 * and caps on each list, so it always finishes inside the dispatcher's
 * timeout. Safe to run twice: every write is the same write again.
 *
 * Auth: /cron/* middleware chain.
 */
import type { Context } from 'hono';
import { getSupabase } from '../lib/supabase.js';
import {
  guardedFetch,
  isMirroredNewsImage,
  isRemovedNewsImage,
  isOwnStorageUrl,
  isPublicHttpsUrl,
  mirrorNewsImage,
  NEWS_MIRROR_PREFIX,
  ownObjectExists,
  probeLink,
} from '../lib/newsImageMirror.js';
import { inPool } from '../lib/workPool.js';
import { DeadlineExceededError, withDeadline } from '../lib/withDeadline.js';
import { checkNewsPicturesAsReader, reportReaderCheck, type ReaderCheck } from '../lib/newsReaderCheck.js';
import { articlePicture, getContextualFallbackImage, NEWS_POSTER_UUID, POKER_IMAGE_ROTATION } from './news-scraper.js';

/** The magazine's own plate (World Hub src/lib/magazine/imageVault.mjs). */
export const MAGAZINE_PLATE_URL = '/api/news/email-image?fallback=1&w=960&h=540';
export const DEADLINE_MS = 25_000;
const SWEEP_BUDGET_MS = DEADLINE_MS;
/** Kept back from DB/image pools so the live reader check and response finish inside DEADLINE_MS. */
export const DEADLINE_RESERVE_MS = 3_500;
/** Strict per-URL probe timeout (<= 4,000 ms) so slow publishers cannot stall pool slots. */
export const PROBE_TIMEOUT_MS = 3_500;
export const ROTATION_SLOT_MS = 15 * 60_000;
export const PER_RUN_NEWS_BATCH = 40;
export const PER_RUN_BACKLOG_BATCH = 40;
export const PER_RUN_VAULT_BATCH = 40;
export const PER_RUN_MANIFEST_BATCH = 40;
const CONCURRENCY = 8;
const MAX_NEWS_ROWS = 240;
const MAX_BACKLOG_ROWS = 240;
const BACKLOG_CONCURRENCY = 10;
const MAX_VAULT_ROWS = 240;
const MAX_MANIFEST_URLS = 200;

export interface SweepReport {
  news: { checked: number; mirrored: number; placeholders: number; inconclusive: number; deadLinks: number; feedPostsUpdated: number; backlogChecked: number; backlogLeft: number };
  magazine: { vaultChecked: number; vaultPlates: number; vaultDeadLinks: number; manifestImagesChecked: number; manifestImagesReplaced: number };
  reader: ReaderCheck | null;
  stoppedEarly: boolean;
  checked_count: number;
  budget_hit: boolean;
  duration_ms: number;
  slice_slot: number;
  errors: string[];
}

/**
 * Deterministic rotating slice over a bounded candidate window so every row is
 * checked across runs without probing hundreds of URLs in one 210s block.
 */
export function selectRotatingSlice<T>(
  items: readonly T[],
  batchSize: number,
  slotIndex: number,
): T[] {
  if (items.length <= batchSize || batchSize <= 0) return [...items];
  const bucketCount = Math.ceil(items.length / batchSize);
  const normalizedSlot = ((slotIndex % bucketCount) + bucketCount) % bucketCount;
  const start = normalizedSlot * batchSize;
  return items.slice(start, start + batchSize);
}

/** Whether a picture address answers with a picture: 'image', 'dead' or 'unknown'. */
export async function probeImage(url: string | null | undefined): Promise<'image' | 'dead' | 'unknown'> {
  if (!url || typeof url !== 'string') return 'dead';
  const absolute = url.startsWith('//') ? `https:${url}` : url;
  let parsed: URL;
  try {
    parsed = new URL(absolute);
  } catch {
    return 'dead';
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return 'dead';
  if (/\.svg$|\/2000\/svg$/i.test(parsed.pathname) && parsed.hostname === 'www.w3.org') return 'dead';
  if (isOwnStorageUrl(absolute)) return (await ownObjectExists(absolute, PROBE_TIMEOUT_MS)) ? 'image' : 'dead';
  if (parsed.protocol !== 'https:' || !(await isPublicHttpsUrl(absolute))) return 'unknown';
  const response = await guardedFetch(absolute, { Accept: 'image/*,*/*;q=0.8' }, PROBE_TIMEOUT_MS);
  if (!response) return 'unknown';
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 404 || response.status === 410) return 'dead';
  if (!response.ok) return 'unknown';
  const type = response.headers.get('content-type') ?? '';
  if (/^text\/html/i.test(type)) return 'dead';
  return 'image';
}

interface NewsRow {
  id: string;
  title: string | null;
  image_url: string | null;
  source_url: string | null;
  source_name: string | null;
  social_post_id?: string | null;
}

async function sweepNews(report: SweepReport, deadline: number, slotIndex: number): Promise<boolean> {
  if (Date.now() > deadline) return true;
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('poker_news')
    .select('id, title, image_url, source_url, source_name, social_post_id')
    .eq('is_archived', false)
    .eq('is_published', true)
    .order('published_at', { ascending: false })
    .limit(MAX_NEWS_ROWS);
  if (error) {
    report.errors.push(`news read: ${error.message}`);
    return false;
  }
  const allRows = (data ?? []) as NewsRow[];
  const rows = selectRotatingSlice(allRows, PER_RUN_NEWS_BATCH, slotIndex);

  return inPool(rows, CONCURRENCY, deadline, async (row) => {
    report.news.checked += 1;

    if (row.source_url && (await probeLink(row.source_url, PROBE_TIMEOUT_MS)) === 'dead') {
      const { error: hideError } = await supabase.from('poker_news').update({ is_published: false }).eq('id', row.id);
      if (hideError) report.errors.push(`news hide: ${hideError.message}`);
      else report.news.deadLinks += 1;
      return;
    }

    await repairNewsPicture(row, report);
  });
}

/**
 * Our own copy of a stock picture. Tries the one that suits the title, then
 * every other: Pexels deleted one of ours, and each story that drew it was
 * left with a broken picture.
 */
async function copiedPlaceholder(title: string | null): Promise<string | null> {
  for (const stock of new Set([getContextualFallbackImage(title ?? ''), ...POKER_IMAGE_ROTATION])) {
    const copy = await mirrorNewsImage(stock, { timeoutMs: PROBE_TIMEOUT_MS }).catch(() => null);
    if (copy) return copy;
  }
  return null;
}

/** A copy of the picture the story's own page declares now, or null. */
async function copiedFromArticle(row: NewsRow): Promise<string | null> {
  const real = await withDeadline(articlePicture(row.source_url), PROBE_TIMEOUT_MS, 'articlePicture').catch(() => null);
  if (!real || real === row.image_url || isStockPicture(real)) return null;
  return mirrorNewsImage(real, { ...refererOf(row), timeoutMs: PROBE_TIMEOUT_MS }).catch(() => null);
}

/** Moves one story's picture onto our storage, or replaces it if it is broken. */
async function repairNewsPicture(row: NewsRow, report: Pick<SweepReport, 'news' | 'errors'>): Promise<void> {
  if (isRemovedNewsImage(row.image_url)) return;
  const supabase = getSupabase();
  const stock = Boolean(row.image_url && isStockPicture(row.image_url));
  let next: string | null = null;

  if (isMirroredNewsImage(row.image_url)) {
    if (await ownObjectExists(row.image_url!, PROBE_TIMEOUT_MS)) return;
  } else if (!stock) {
    next = await mirrorNewsImage(row.image_url, { ...refererOf(row), timeoutMs: PROBE_TIMEOUT_MS }).catch(() => null);
    if (!next && (await probeImage(row.image_url)) !== 'dead') {
      report.news.inconclusive += 1;
      return;
    }
  }

  // Broken, missing or only ever a stock picture: ask the story's own page
  // before settling for a placeholder.
  next ??= await copiedFromArticle(row);
  if (next) {
    report.news.mirrored += 1;
  } else {
    next = await copiedPlaceholder(row.title);
    if (!next) {
      report.news.inconclusive += 1;
      return;
    }
    report.news.placeholders += 1;
  }
  if (!next || next === row.image_url) return;

  const { error: writeError } = await supabase.from('poker_news').update({ image_url: next }).eq('id', row.id);
  if (writeError) {
    report.errors.push(`news image write: ${writeError.message}`);
    return;
  }
  if (row.social_post_id) {
    const { data: linkedPosts, error: linkedError } = await supabase
      .from('social_posts')
      .update({ media_urls: [next] })
      .eq('id', row.social_post_id)
      .select('id');
    if (linkedError) report.errors.push(`feed post write: ${linkedError.message}`);
    else report.news.feedPostsUpdated += Array.isArray(linkedPosts) ? linkedPosts.length : 0;
  }
  if (row.source_url) {
    const { data: posts, error: postError } = await supabase
      .from('social_posts')
      .update({ media_urls: [next] })
      .eq('author_id', NEWS_POSTER_UUID)
      .eq('metadata->>article_url', row.source_url)
      .select('id');
    if (postError) report.errors.push(`feed post write: ${postError.message}`);
    else report.news.feedPostsUpdated += Array.isArray(posts) ? posts.length : 0;
  }
}

/** Published stories of any age whose picture is still somebody else's. */
async function sweepNewsBacklog(
  report: Pick<SweepReport, 'news' | 'errors'>,
  deadline: number,
  slotIndex = 0,
): Promise<boolean> {
  if (Date.now() > deadline) return true;
  const { data, error, count } = await getSupabase()
    .from('poker_news')
    .select('id, title, image_url, source_url, source_name, social_post_id', { count: 'exact' })
    .eq('is_published', true)
    .or(`image_url.is.null,and(image_url.not.like.*/${NEWS_MIRROR_PREFIX}/*,image_url.not.like.*ytimg.com/*)`)
    .order('published_at', { ascending: false })
    .limit(MAX_BACKLOG_ROWS);
  if (error) {
    report.errors.push(`news backlog read: ${error.message}`);
    return false;
  }
  const allRows = (data ?? []) as NewsRow[];
  const rows = selectRotatingSlice(allRows, PER_RUN_BACKLOG_BATCH, slotIndex);
  const before = report.news.mirrored + report.news.placeholders;
  const stopped = await inPool(rows, BACKLOG_CONCURRENCY, deadline, async (row) => {
    report.news.backlogChecked += 1;
    await repairNewsPicture(row, report);
  });
  report.news.backlogLeft = Math.max(0, (count ?? allRows.length) - (report.news.mirrored + report.news.placeholders - before));
  return stopped || rows.length < allRows.length;
}

function refererOf(row: NewsRow): { referer?: string } {
  try {
    return row.source_url ? { referer: `${new URL(row.source_url).origin}/` } : {};
  } catch {
    return {};
  }
}

function isStockPicture(url: string): boolean {
  return /(^|\.)pexels\.com$/i.test(safeHost(url));
}

function safeHost(url: string): string {
  try {
    return new URL(url.startsWith('//') ? `https:${url}` : url).hostname;
  } catch {
    return '';
  }
}

/** YYYY-MM in UTC for `date`. */
export function issuePeriodOf(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

interface VaultRow {
  id: string;
  issue_period: string;
  vaulted_image_url: string | null;
  canonical_url: string | null;
  is_excluded: boolean | null;
}

async function sweepMagazine(report: SweepReport, deadline: number, slotIndex: number): Promise<boolean> {
  if (Date.now() > deadline) return true;
  const supabase = getSupabase();
  const { data: issues, error: issueError } = await supabase
    .from('magazine_issues')
    .select('id, issue_period, status, cover_image_url, manifest_json')
    .order('issue_period', { ascending: false })
    .limit(3);
  if (issueError) {
    report.errors.push(`issues read: ${issueError.message}`);
    return false;
  }
  const issueRows = (issues ?? []) as Array<{
    id: string;
    issue_period: string;
    status: string;
    cover_image_url: string | null;
    manifest_json: unknown;
  }>;
  const published = issueRows.find((i) => i.status === 'published') ?? null;
  const publishedPeriods = new Set(issueRows.filter((i) => i.status === 'published').map((i) => i.issue_period));
  const openPeriod = issuePeriodOf(new Date());
  const periods = [...new Set([openPeriod, ...(published ? [published.issue_period] : [])])];

  const { data: vault, error: vaultError } = await supabase
    .from('magazine_vault_items')
    .select('id, issue_period, vaulted_image_url, canonical_url, is_excluded')
    .in('issue_period', periods)
    .limit(MAX_VAULT_ROWS);
  if (vaultError) {
    report.errors.push(`vault read: ${vaultError.message}`);
    return false;
  }

  const allVaultRows = (vault ?? []) as VaultRow[];
  const vaultSlice = selectRotatingSlice(allVaultRows, PER_RUN_VAULT_BATCH, slotIndex);
  const stopped = await inPool(vaultSlice, CONCURRENCY, deadline, async (item) => {
    report.magazine.vaultChecked += 1;
    if (isOwnStorageUrl(item.vaulted_image_url) && !(await ownObjectExists(item.vaulted_image_url!, PROBE_TIMEOUT_MS))) {
      const { error } = await supabase
        .from('magazine_vault_items')
        .update({ vaulted_image_url: MAGAZINE_PLATE_URL })
        .eq('id', item.id);
      if (error) report.errors.push(`vault image write: ${error.message}`);
      else report.magazine.vaultPlates += 1;
    }
    if (
      !publishedPeriods.has(item.issue_period)
      && !item.is_excluded
      && item.canonical_url
      && /^https:\/\//i.test(item.canonical_url)
      && !/^https:\/\/(www\.)?smarter\.poker\//i.test(item.canonical_url)
      && (await probeLink(item.canonical_url, PROBE_TIMEOUT_MS)) === 'dead'
    ) {
      const { error } = await supabase.from('magazine_vault_items').update({ is_excluded: true }).eq('id', item.id);
      if (error) report.errors.push(`vault exclude write: ${error.message}`);
      else report.magazine.vaultDeadLinks += 1;
    }
  });
  if (stopped || !published) return stopped;

  // The published issue's pages: swap any picture of ours that is gone.
  const urls = new Set<string>();
  collectOwnUrls(published.manifest_json, urls);
  if (published.cover_image_url && isOwnStorageUrl(published.cover_image_url)) urls.add(published.cover_image_url);
  const broken = new Set<string>();
  const manifestWindow = [...urls].slice(0, MAX_MANIFEST_URLS);
  const manifestSlice = selectRotatingSlice(manifestWindow, PER_RUN_MANIFEST_BATCH, slotIndex);
  const stoppedManifest = await inPool(manifestSlice, CONCURRENCY, deadline, async (url) => {
    report.magazine.manifestImagesChecked += 1;
    if (!(await ownObjectExists(url, PROBE_TIMEOUT_MS))) broken.add(url);
  });
  if (broken.size > 0) {
    const manifest = replaceStrings(published.manifest_json, broken, MAGAZINE_PLATE_URL);
    const patch: Record<string, unknown> = { manifest_json: manifest };
    if (published.cover_image_url && broken.has(published.cover_image_url)) patch.cover_image_url = MAGAZINE_PLATE_URL;
    const { error } = await supabase.from('magazine_issues').update(patch).eq('id', published.id);
    if (error) report.errors.push(`manifest write: ${error.message}`);
    else report.magazine.manifestImagesReplaced += broken.size;
  }
  return stoppedManifest;
}

/** Every string in `value` that is an object on our own storage. */
export function collectOwnUrls(value: unknown, into: Set<string>): void {
  if (typeof value === 'string') {
    if (isOwnStorageUrl(value)) into.add(value);
  } else if (Array.isArray(value)) {
    for (const v of value) collectOwnUrls(v, into);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) collectOwnUrls(v, into);
  }
}

/** A copy of `value` with every string in `targets` replaced by `replacement`. */
export function replaceStrings(value: unknown, targets: Set<string>, replacement: string): unknown {
  if (typeof value === 'string') return targets.has(value) ? replacement : value;
  if (Array.isArray(value)) return value.map((v) => replaceStrings(v, targets, replacement));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, replaceStrings(v, targets, replacement)]),
    );
  }
  return value;
}

const emptyNewsReport = (): SweepReport['news'] => ({ checked: 0, mirrored: 0, placeholders: 0, inconclusive: 0, deadLinks: 0, feedPostsUpdated: 0, backlogChecked: 0, backlogLeft: 0 });

export async function runImageHealthSweep(
  budgetMs = SWEEP_BUDGET_MS,
  slotIndex = Math.floor(Date.now() / ROTATION_SLOT_MS),
): Promise<SweepReport> {
  const startedAt = Date.now();
  const report: SweepReport = {
    news: emptyNewsReport(),
    magazine: { vaultChecked: 0, vaultPlates: 0, vaultDeadLinks: 0, manifestImagesChecked: 0, manifestImagesReplaced: 0 },
    reader: null,
    stoppedEarly: false,
    checked_count: 0,
    budget_hit: false,
    duration_ms: 0,
    slice_slot: slotIndex,
    errors: [],
  };
  const hardDeadline = startedAt + budgetMs;
  const reserveMs = Math.min(DEADLINE_RESERVE_MS, Math.max(0, Math.floor(budgetMs * 0.2)));
  const poolDeadline = hardDeadline - reserveMs;
  // Magazine first: it is small and a published issue is what readers keep.
  const magazineStopped = await sweepMagazine(report, poolDeadline, slotIndex);
  const newsStopped = await sweepNews(report, poolDeadline, slotIndex);
  const backlogStopped = await sweepNewsBacklog(report, poolDeadline, slotIndex);
  let budgetHit = Date.now() >= poolDeadline || magazineStopped || newsStopped;
  report.stoppedEarly = magazineStopped || newsStopped || backlogStopped;

  const remainingForReader = hardDeadline - Date.now();
  if (remainingForReader >= 1_000) {
    try {
      report.reader = await withDeadline(
        checkNewsPicturesAsReader(),
        remainingForReader,
        'reader picture check',
      );
      await reportReaderCheck(report.reader);
      if (!report.reader.healthy) {
        report.errors.push(`reader check: ${report.reader.failed}/${report.reader.checked} pictures did not load`);
      }
    } catch (err) {
      if (err instanceof DeadlineExceededError) {
        budgetHit = true;
        report.stoppedEarly = true;
      } else {
        report.errors.push(`reader check: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } else {
    budgetHit = true;
    report.stoppedEarly = true;
  }

  report.checked_count =
    report.news.checked +
    report.news.backlogChecked +
    report.magazine.vaultChecked +
    report.magazine.manifestImagesChecked +
    (report.reader?.checked ?? 0);
  report.budget_hit = budgetHit;
  report.duration_ms = Date.now() - startedAt;
  return report;
}

/** One short turn at the backlog, taken by the two-hourly scraper. */
export async function copyNewsBacklog(budgetMs: number): Promise<{ checked: number; left: number; errors: string[] }> {
  const part = { news: emptyNewsReport(), errors: [] as string[] };
  if (budgetMs > 0) {
    const slotIndex = Math.floor(Date.now() / ROTATION_SLOT_MS);
    await sweepNewsBacklog(part, Date.now() + budgetMs, slotIndex);
  }
  return { checked: part.news.backlogChecked, left: part.news.backlogLeft, errors: part.errors };
}

export async function imageHealthSweep(c: Context) {
  try {
    const report = await runImageHealthSweep();
    return c.json({
      success: report.errors.length === 0,
      checked_count: report.checked_count,
      budget_hit: report.budget_hit,
      duration_ms: report.duration_ms,
      deadline_ms: DEADLINE_MS,
      timestamp: new Date().toISOString(),
      report,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[image-health-sweep] fatal:', msg);
    return c.json({ success: false, error: msg }, 500);
  }
}
