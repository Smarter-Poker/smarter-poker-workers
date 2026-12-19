import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { inPool } from './workPool.js';
import { topicFromHeadline } from './newsTopics.js';
import { topicChanges } from './newsTopicSort.js';
import { QUIET_LIMIT_HOURS, quietSources } from './newsQuietSources.js';
import { isRemovedNewsImage } from './newsImageMirror.js';
import { articleText, measuredMinutes, needsAPerson, summaryProblem, writeSummary } from './newsSummaries.js';

const create = vi.hoisted(() => vi.fn());
vi.mock('./grok.js', () => ({ getGrokClient: () => ({ chat: { completions: { create } } }), getOptionalGrokApiKey: () => 'x' }));

describe('inPool', () => {
  it('starts the next item as soon as one slot is free, not when the batch ends', async () => {
    const started: string[] = [];
    let releaseSlow = () => {};
    const slow = new Promise<void>((r) => { releaseSlow = r; });
    const run = inPool(['slow', 'a', 'b', 'c', 'd'], 2, Date.now() + 5_000, async (item) => {
      started.push(item);
      if (item === 'slow') await slow;
    });
    await vi.waitFor(() => expect(started).toEqual(['slow', 'a', 'b', 'c', 'd']));
    releaseSlow();
    expect(await run).toBe(false);
  });
  it('never exceeds its size, survives a failure and starts nothing after the deadline', async () => {
    let now = 0;
    let most = 0;
    await inPool(Array.from({ length: 30 }, (_, i) => i), 4, Date.now() + 5_000, async (i) => {
      now += 1; most = Math.max(most, now);
      await new Promise((r) => setTimeout(r, 1));
      now -= 1;
      if (i % 3 === 0) throw new Error('one bad picture');
    });
    expect(most).toBe(4);
    expect(now).toBe(0);
    const work = vi.fn();
    expect(await inPool([1, 2], 2, Date.now() - 1, work)).toBe(true);
    expect(work).not.toHaveBeenCalled();
  });
});

describe('topicFromHeadline', () => {
  it.each([
    ['Alex Foxen Wins WSOP Paradise Super Main Event For $8 Million', 'results'],
    ['Chahn Jung Wins WPT Bay 101 Shooting Star Championship', 'results'],
    ['PartyPoker Tour Announces 2027 Schedule With Five New Locations', 'tournament'],
    ['Two bubbles burst as just 100 remain in WPT World Championship', 'tournament'],
    ['24 States Sue Goverment Commission Over Prediction Market Gambling', 'legal'],
    ["Was Jeremy Becker's Tournament-Ending Hero Call GTO Approved?", 'strategy'],
    ['WPT Global Celebrates AoF Launch with a 100% Rakeback Week', 'online'],
    ["London's Iconic Trocadero Set to Open New Casino and Entertainment Venue", 'industry'],
    ['Event #24: $300 Progressive Bounty NLH (Running Aces Casino)', 'tournament'],
    ['Nick Schulman Seizes Eighth WSOP Bracelet With H.O.R.S.E. Victory', 'results'],
    ['Benjamin Rolle Wins WSOP Online Millionaire Maker For $1.4 Million', 'results'],
    ['Your best chance to win a WSOP Circuit ring may be just ahead at Council Bluffs', 'tournament'],
    ['Last Chance: Claim Cash & Tickets in the FanDuel Summer Sendoff Freeroll Series!', 'online'],
    ['City Of Springfield Sues MGM Casino', 'legal'],
    ["'Incredibly overwhelming' - Garrett Adelstein breaks down epic new J-4 video", 'news'],
  ])('%s is %s', (title, topic) => expect(topicFromHeadline(title)).toBe(topic));
});

describe('topicChanges', () => {
  it('moves only stories whose label is wrong, and nothing on a second pass', () => {
    const rows = [
      { id: '1', title: 'Alex Foxen Wins WSOP Paradise Super Main Event', category: 'news', source_name: 'PokerNews' },
      { id: '2', title: 'City Of Springfield Sues MGM Casino', category: 'legal', source_name: 'CardPlayer' },
      { id: '3', title: 'A Quiet Week', category: 'industry', source_name: 'Pokerfuse' },
      { id: '4', title: 'A Quiet Week', category: 'tournament', source_name: 'MSPT' },
    ];
    const changes = topicChanges(rows);
    expect([...changes]).toEqual([['results', ['1']]]);
    const after = rows.map((r) => ({ ...r, category: [...changes].find(([, ids]) => ids.includes(r.id))?.[0] ?? r.category }));
    expect(topicChanges(after).size).toBe(0);
  });
});

describe('quietSources', () => {
  const now = new Date('2026-12-18T12:00:00Z');
  const ago = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();
  it('names only the source that is past its own limit', () => {
    const seen = Object.fromEntries(Object.keys(QUIET_LIMIT_HOURS).map((s) => [s, ago(40)]));
    expect(quietSources(seen, now)).toEqual([]);
    expect(quietSources({ ...seen, PokerNews: ago(49) }, now)).toEqual([{ source: 'PokerNews', hours: 49, limit: 48 }]);
    expect(quietSources({ ...seen, WSOP: null }, now)).toEqual([{ source: 'WSOP', hours: null, limit: 240 }]);
  });
});

const ARTICLE = `${'Alex Foxen defeated Thomas Eychenne heads up to win the $50,000 Super Main Event in the Bahamas for $8,000,000 on Thursday night. '.repeat(1)}${'The field of 1,204 players had been cut to seven over five days of play at the resort. '.repeat(12)}`;

describe('articleText and measuredMinutes', () => {
  it('reads the paragraphs of the article and nothing else', () => {
    const html = `<nav><p>${'menu '.repeat(300)}</p></nav><article><p>${'word '.repeat(450)}</p><script>${'x '.repeat(999)}</script><figure><p>${'caption '.repeat(60)}</p></figure></article><p>${'related '.repeat(200)}</p>`;
    const text = articleText(html);
    expect(text).not.toMatch(/menu|caption|related/);
    expect(measuredMinutes(text)).toBe(2);
  });
  it('measures nothing when there is no article, instead of guessing', () => {
    expect(measuredMinutes(articleText('<p>Please enable JavaScript to continue reading this page.</p>'))).toBeNull();
  });
});

describe('summaryProblem', () => {
  const good = 'Foxen beat Eychenne in the Bahamas to take the title and $8,000,000. It was the biggest buy-in of the festival, and 1,204 entrants started it.';
  it('passes our own words with the article\'s figures', () => expect(summaryProblem(good, ARTICLE, 'Foxen Wins')).toBeNull());
  it('refuses an invented figure', () => expect(summaryProblem(good.replace('1,204', '1,304'), ARTICLE, 'Foxen Wins')).toMatch(/number not in the article: 1304/));
  it('refuses the publisher\'s own sentence', () => expect(summaryProblem(`The field of 1,204 players had been cut to seven over five days of play. ${good}`, ARTICLE, 't')).toBe('copied wording'));
  it('refuses a misspelled name, an invented name at sentence start, and unreadable money', () => {
    expect(summaryProblem(good.replace('beat Eychenne', 'beat Eychene'), ARTICLE, 'Foxen Wins')).toBe('name not in the article: Eychene');
    expect(summaryProblem(good.replace('Foxen beat', 'Dana Foxen beat'), ARTICLE, 'Foxen Wins')).toBe('name not in the article: Dana');
    expect(summaryProblem(good.replace('Foxen beat', 'Despite Alex Foxen beating'), ARTICLE, 'Foxen Wins')).toBeNull();
    expect(summaryProblem(good.replace('$8,000,000', '8000000 dollars'), ARTICLE, 'Foxen Wins')).toMatch(/money/);
    expect(summaryProblem(good.replace("beat Eychenne", "beat Eychenne's stack"), ARTICLE, 'Foxen Wins')).toBeNull();
  });
  it.each([
    ['Did Robbi Cheat? What to Expect from the Documentary', true],
    ['Three UFC Fighters Indicted In Match Fixing Scheme', true],
    ["'I'm done' - Kabrhel accuses Negreanu of trying to get him banned from WSOP", true],
    ['Alex Foxen Wins WSOP Paradise Super Main Event For $8 Million', false],
    ['First Legal Poker Room in New York City History Opens to Packed House', false],
  ])('writes nothing about a story that could harm someone: %s', (title, held) => expect(needsAPerson(title, '')).toBe(held));
  it('refuses one sentence, links and talk about itself', () => {
    expect(summaryProblem(`${good.split('. ')[0]} after a long final day at the resort tables.`, ARTICLE, 't')).toBe('sentences');
    expect(summaryProblem(`${good} See https://x.com now.`, ARTICLE, 't')).toBe('wording');
  });
});

describe('writeSummary', () => {
  beforeEach(() => create.mockReset());
  const answer = (o: unknown) => ({ choices: [{ message: { content: typeof o === 'string' ? o : JSON.stringify(o) } }] });
  const ok = 'Foxen beat Eychenne in the Bahamas to take the title and $8,000,000. It drew 1,204 entrants and took most of a week to finish.';
  it('asks again once when the first answer fails, and keeps only names the article contains', async () => {
    create.mockResolvedValueOnce(answer({ summary: `${ok} He won 99 of 100 hands.`, topic: 'results', names: [] }));
    create.mockResolvedValueOnce(answer({ summary: ok, topic: 'results', names: ['Alex Foxen', 'Phil Ivey', 'timed'] }));
    expect(await writeSummary('Foxen Wins', ARTICLE)).toEqual({ summary: ok, topic: 'results', names: ['Alex Foxen'] });
    expect(create).toHaveBeenCalledTimes(2);
  });
  it('publishes nothing when both answers fail', async () => {
    create.mockResolvedValue(answer('not json'));
    expect(await writeSummary('Foxen Wins', ARTICLE)).toBeNull();
    expect(create).toHaveBeenCalledTimes(2);
  });
});

describe('the news desk stays wired in', () => {
  const scraper = readFileSync(new URL('../routes/news-scraper.ts', import.meta.url), 'utf8');
  const pokerNewsCron = readFileSync(new URL('../routes/poker-news.ts', import.meta.url), 'utf8');
  const sweep = readFileSync(new URL('../routes/image-health-sweep.ts', import.meta.url), 'utf8');
  it('never lets the database invent a read time or raw RSS summary in either news importer', () => {
    expect(scraper).toMatch(/read_time: null,/);
    expect(pokerNewsCron).toMatch(/read_time: null,/);
    expect(pokerNewsCron).toMatch(/summary: null,/);
    expect(pokerNewsCron).toContain('topicFromHeadline(');
    expect(pokerNewsCron).toContain('mirrorNewsImage(');
  });
  it('asks whether a story needs a person before writing about it', () => expect(readFileSync(new URL('./newsSummaries.ts', import.meta.url), 'utf8')).toMatch(/heldBack = needsAPerson\(row\.title, article\);\s*if \(canWrite && !heldBack\)/));
  it('gives a story its own topic, not its source\'s', () => expect(scraper).toContain('category: topicFromHeadline(article.title, article.source.category)'));
  it('runs summaries, the quiet check and alerts on every turn', () => {
    expect(scraper).toContain('summariseRecentStories(');
    expect(scraper).toContain('checkQuietSources()');
    expect(scraper).toContain('sortStoriesByTopic()');
    expect(scraper).toContain('sendNewsAlerts(results.totalSaved === 0)');
    expect(scraper).toContain('reportAlertDelivery(problem)');
  });
  it('tells the site about stories with an identity the site can check', async () => {
    const { sendNewsAlerts } = await import('../routes/news-scraper.js');
    const seen: Array<[string, RequestInit]> = [];
    let status = 200;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      seen.push([url, init]);
      return new Response(JSON.stringify(status === 200 ? { pushed: 2, recipients: 5 } : { error: 'Unauthorized' }), { status });
    });
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-identity');
    vi.stubEnv('CRON_SECRET', 'this-machine-only');
    try {
      expect(await sendNewsAlerts(false)).toBe('2 sent to 5');
      expect(await sendNewsAlerts(true)).toBe('ready for 5');
      expect(seen.map(([url]) => url.includes('dryRun=1'))).toEqual([false, true]);
      expect(seen.every(([, init]) => (init.headers as Record<string, string>).Authorization === 'Bearer service-identity')).toBe(true);
      status = 401;
      await expect(sendNewsAlerts(true)).rejects.toThrow('HTTP 401 Unauthorized');
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });
  it('watches every source it scrapes', () => {
    const names = [...scraper.slice(scraper.indexOf('const NEWS_SOURCES'), scraper.indexOf('KEYWORD_IMAGES')).matchAll(/name: '([^']+)'/g)].map((m) => m[1]);
    expect(names.sort()).toEqual(Object.keys(QUIET_LIMIT_HOURS).sort());
  });
  it('never brings back a picture taken down on request', () => {
    const copy = 'https://k.supabase.co/storage/v1/object/public/images/news-mirror/pnimg.net/' + 'a'.repeat(32);
    expect(isRemovedNewsImage(`${copy}?removed=1`)).toBe(true);
    expect(isRemovedNewsImage(copy)).toBe(false);
    expect(isRemovedNewsImage('https://pnimg.net/a.jpg?removed=1')).toBe(false);
    expect(sweep).toMatch(/async function repairNewsPicture[^{]*\{\s*if \(isRemovedNewsImage\(row\.image_url\)\) return;/);
    const mirror = readFileSync(new URL('./newsImageMirror.ts', import.meta.url), 'utf8');
    expect(mirror).toContain('upsert: false');
    expect(mirror).not.toContain('upsert: true');
  });
  it('copies pictures through the pool, never in waiting batches', () => {
    expect(sweep).toContain('inPool(rows, BACKLOG_CONCURRENCY');
    expect(sweep).not.toContain('inBatches');
  });
});
afterEach(() => vi.useRealTimers());
