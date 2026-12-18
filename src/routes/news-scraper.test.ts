import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  rows: [] as Array<{ id: string; title: string; source_url: string }>,
  updates: [] as Array<{ id: string; patch: Record<string, unknown> }>,
}));

// The scrapers resolve every host before fetching it (src/lib/publicUrl.ts).
// Tests stay offline: every name resolves to a public documentation address.
vi.mock('node:dns/promises', () => ({
  lookup: async () => [{ address: '93.184.216.34', family: 4 }],
}));

vi.mock('../lib/supabase.js', () => ({
  getSupabase: () => ({
    from: () => {
      let patch: Record<string, unknown> | null = null;
      const q = {
        select: () => q,
        eq: (_col: string, value: string) => {
          if (patch) {
            db.updates.push({ id: value, patch });
            return Promise.resolve({ error: null });
          }
          return q;
        },
        order: () => q,
        range: (from: number, to: number) =>
          Promise.resolve({ data: db.rows.slice(from, to + 1), error: null }),
        update: (p: Record<string, unknown>) => {
          patch = p;
          return q;
        },
      };
      return q;
    },
  }),
}));

vi.mock('../lib/newsImageMirror.js', () => ({
  isMirroredNewsImage: (u: string) => u.includes('/public/images/news-mirror/'),
  mirrorNewsImage: vi.fn(async (u: string, o: { referer?: string }) =>
    u.includes('refused') || o.referer !== 'https://www.cardplayer.com/'
      ? null
      : 'https://kuklfnapbkmacvwxktbh.supabase.co/storage/v1/object/public/images/news-mirror/www.cardplayer.com/abc'),
}));

import {
  extractArticleTitle,
  mirrorArticleImage,
  healPokerOrgHeadlines,
  legacySlugTitle,
  scrapePokerOrg,
  scrapePokerStarsBlog,
} from './news-scraper.js';

const source = {
  box: 7,
  name: 'PokerStars Blog',
  type: 'scrape' as const,
  url: 'https://www.pokerstarsblog.com/',
  baseUrl: 'https://www.pokerstarsblog.com',
  icon: '♠️',
  category: 'news',
};

describe('PokerStars Blog source', () => {
  it('extracts only real editorial cards and decodes titles', async () => {
    const html = `
      <a href="/poker/learn/news/ept-barcelona-final-table/">
        <img data-src="https://cdn.example/ept.webp" />
        <h3 class="h4">EPT Barcelona: Foxen &amp; Mateos reach the final table &#8217;26 &#x2013; live</h3>
      </a>
      <a href="/poker/deposit/"><h3 class="h4">Deposit now</h3></a>
    `;
    const rows = await scrapePokerStarsBlog(html, source);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      url: 'https://www.pokerstarsblog.com/poker/learn/news/ept-barcelona-final-table/',
      title: 'EPT Barcelona: Foxen & Mateos reach the final table ’26 – live',
      image: 'https://cdn.example/ept.webp',
    });
  });

  it('deduplicates repeated cards and rejects fragment/query variants', async () => {
    const card = `<a href="/poker/learn/news/one-story/"><h3>A sufficiently descriptive poker headline</h3></a>`;
    const html = card + card
      + `<a href="/poker/learn/news/ignored/?ref=home"><h3>Ignored query link headline</h3></a>`;
    const rows = await scrapePokerStarsBlog(html, source);
    expect(rows).toHaveLength(1);
  });
});

const pokerOrg = {
  box: 5,
  name: 'Poker.org',
  type: 'scrape' as const,
  url: 'https://www.poker.org/',
  baseUrl: 'https://www.poker.org',
  icon: '♦️',
  category: 'news',
};

const DEEB_URL =
  'https://www.poker.org/latest-news/its-unfair-shaun-deeb-names-his-huge-favorite-for-wsop-poy-agrzl0H8FSSt/';
const APT_URL =
  'https://www.poker.org/latest-news/apt-jeju-classic-kicks-off-2027-with-104-events-and-3.76m-in-guarantees-aZyUX0k5aGm7/';
const DEAD_URL = 'https://www.poker.org/latest-news/a-story-whose-page-has-no-headline-aBcDeFgHiJkL/';

function articlePage(title: string): string {
  return `<html><head>
    <title>${title} | Poker.org</title>
    <meta property="og:title" content="${title}" />
    <meta property="og:image" content="https://media.poker.org/prod/images/x.jpg" />
  </head><body><h1>${title}</h1></body></html>`;
}

const PAGES: Record<string, string> = {
  [DEEB_URL]: articlePage('&#039;It&#039;s unfair&#039;: Shaun Deeb names his huge favorite for WSOP POY'),
  [APT_URL]: articlePage('APT Jeju Classic kicks off 2027 with 104 events and $3.76M in guarantees'),
  [DEAD_URL]: '<html><head><meta property="og:image" content="https://media.poker.org/y.jpg"></head><body></body></html>',
};

function stubPokerOrgFetch(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.includes('/sitemaps/article-')) {
        const body = url.includes(`-${new Date().getUTCFullYear()}-${new Date().getUTCMonth() + 1}.xml`)
          ? `<urlset><url><loc>${DEEB_URL}</loc></url><url><loc>${DEAD_URL}</loc></url>`
            + `<url><loc>https://www.poker.org/poker-strategy/not-news-aBcDeFgHiJkL/</loc></url>`
            + `<url><loc>${APT_URL}</loc></url></urlset>`
          : '<urlset></urlset>';
        return new Response(body, { status: 200 });
      }
      const page = PAGES[url];
      return page ? new Response(page, { status: 200 }) : new Response('', { status: 404 });
    }),
  );
}

describe('extractArticleTitle', () => {
  it('reads og:title, decodes entities and keeps apostrophes inside double quotes', () => {
    const html = `<meta property="og:title" content="'It's unfair': Shaun Deeb names his huge favorite for WSOP POY">`;
    expect(extractArticleTitle(html, 'Poker.org')).toBe(
      "'It's unfair': Shaun Deeb names his huge favorite for WSOP POY",
    );
  });

  it('accepts content before property and single-quoted values holding double quotes', () => {
    const html = `<meta content='Hellmuth: "That left a real bad taste in my mouth"' property='og:title'>`;
    expect(extractArticleTitle(html)).toBe('Hellmuth: "That left a real bad taste in my mouth"');
  });

  it('falls back through twitter:title, JSON-LD, h1 and title, stripping the site suffix', () => {
    expect(extractArticleTitle('<meta name="twitter:title" content="Beyond the $32.5M: APT Championship">', 'Poker.org'))
      .toBe('Beyond the $32.5M: APT Championship');
    expect(extractArticleTitle(
      '<script type="application/ld+json">{"@type":"NewsArticle","headline":"Phil Galfond\\u2019s vision pays off"}</script>',
    )).toBe('Phil Galfond\u2019s vision pays off');
    expect(extractArticleTitle('<h1 class="t"><span>$30 into $3K: big Sunday scores</span></h1>')).toBe(
      '$30 into $3K: big Sunday scores',
    );
    expect(extractArticleTitle('<title>Norman Chad\'s WSOP Paradise predictions | Poker.org</title>', 'Poker.org'))
      .toBe("Norman Chad's WSOP Paradise predictions");
  });

  it('returns null when the page has no headline, never the site name alone', () => {
    expect(extractArticleTitle(null)).toBeNull();
    expect(extractArticleTitle('<html><body><p>no headline</p></body></html>')).toBeNull();
    expect(extractArticleTitle('<title>Poker.org</title>', 'Poker.org')).toBeNull();
  });
});

describe('Poker.org source', () => {
  beforeEach(() => stubPokerOrgFetch());
  afterEach(() => vi.unstubAllGlobals());

  it('titles stories with the headline their page publishes, never their address', async () => {
    const rows = await scrapePokerOrg('', pokerOrg);
    expect(rows.map((r) => r.url)).toEqual([DEEB_URL, APT_URL]);
    expect(rows[0]?.title).toBe("'It's unfair': Shaun Deeb names his huge favorite for WSOP POY");
    expect(rows[1]?.title).toBe('APT Jeju Classic kicks off 2027 with 104 events and $3.76M in guarantees');
    for (const row of rows) expect(row.title).not.toBe(legacySlugTitle(row.url));
    expect(rows[0]?.image).toBe('https://media.poker.org/prod/images/x.jpg');
  });

  it('skips a story whose page gives no headline instead of rebuilding one', async () => {
    const rows = await scrapePokerOrg('', pokerOrg);
    expect(rows.find((r) => r.url === DEAD_URL)).toBeUndefined();
  });
});

describe('healPokerOrgHeadlines', () => {
  beforeEach(() => {
    stubPokerOrgFetch();
    db.updates.length = 0;
    db.rows = [
      { id: 'deeb', title: legacySlugTitle(DEEB_URL), source_url: DEEB_URL },
      { id: 'good', title: 'Already a real headline, left alone', source_url: APT_URL },
      { id: 'dead', title: legacySlugTitle(DEAD_URL), source_url: DEAD_URL },
      { id: 'apt', title: legacySlugTitle(APT_URL), source_url: APT_URL },
    ];
  });
  afterEach(() => vi.unstubAllGlobals());

  it('recognises the address-built titles saved before the fix', () => {
    expect(legacySlugTitle(DEEB_URL)).toBe('Its Unfair Shaun Deeb Names His Huge Favorite For Wsop Poy');
  });

  it('rewrites only address-built titles, with the page headline, and leaves the rest', async () => {
    const result = await healPokerOrgHeadlines();
    expect(result).toEqual({ checked: 3, healed: 2 });
    expect(db.updates).toEqual([
      {
        id: 'deeb',
        patch: {
          title: "'It's unfair': Shaun Deeb names his huge favorite for WSOP POY",
          excerpt: "'It's unfair': Shaun Deeb names his huge favorite for WSOP POY",
        },
      },
      {
        id: 'apt',
        patch: {
          title: 'APT Jeju Classic kicks off 2027 with 104 events and $3.76M in guarantees',
          excerpt: 'APT Jeju Classic kicks off 2027 with 104 events and $3.76M in guarantees',
        },
      },
    ]);
    for (const u of db.updates) expect(Object.keys(u.patch).sort()).toEqual(['excerpt', 'title']);
  });

  it('stops at its per-run limit', async () => {
    const result = await healPokerOrgHeadlines(1);
    expect(result.healed).toBe(1);
  });
});

describe('Poker.org headline source contract', () => {
  it('never builds a saved Poker.org title from the address', () => {
    const src = readFileSync(new URL('./news-scraper.ts', import.meta.url), 'utf8');
    const start = src.indexOf('export async function scrapePokerOrg(');
    const body = src.slice(start, src.indexOf('\n}\n', start));
    expect(body).toContain('extractArticleTitle(articleHtml');
    expect(body).not.toMatch(/legacySlugTitle|\.split\('-'\)/);
  });
});

describe('every saved picture is our own copy', () => {
  const cardPlayer = {
    box: 3,
    name: 'CardPlayer',
    type: 'rss' as const,
    url: 'https://www.cardplayer.com/poker-news.rss',
    baseUrl: 'https://www.cardplayer.com',
    icon: '♣️',
    category: 'news',
  };

  it('copies CardPlayer pictures when the story is pulled in', async () => {
    const article = { url: 'https://www.cardplayer.com/poker-news/1-a', title: 'A headline long enough', image: 'https://www.cardplayer.com/wp-content/uploads/2026/12/Walsworth.jpeg', source: cardPlayer };
    expect(await mirrorArticleImage(article)).toBe(true);
    expect(article.image).toContain('/storage/v1/object/public/images/news-mirror/');
  });

  it('keeps the original when the copy fails, and copies a stock placeholder like any other', async () => {
    const refused = { url: 'u', title: 't', image: 'https://www.cardplayer.com/wp-content/uploads/refused.jpg', source: cardPlayer };
    expect(await mirrorArticleImage(refused)).toBe(false);
    expect(refused.image).toBe('https://www.cardplayer.com/wp-content/uploads/refused.jpg');
    const stock = { url: 'u', title: 't', image: 'https://images.pexels.com/photos/1/p.jpeg?w=600', source: cardPlayer };
    expect(await mirrorArticleImage(stock)).toBe(true);
    expect(stock.image).toContain('/images/news-mirror/');
  });

  it('reads the article og:image for CardPlayer before any fallback', () => {
    const src = readFileSync(new URL('./news-scraper.ts', import.meta.url), 'utf8');
    const body = src.slice(src.indexOf('async function scrapeRSS('), src.indexOf('async function scrapeMSPT('));
    expect(body).toMatch(/if \(!image && item\.link\) \{\s*const articleHtml = await fetchArticlePage\(item\.link\);/);
    expect(body.indexOf('fetchArticlePage(item.link)')).toBeLessThan(body.indexOf('extractCardPlayerImage(item.link)'));
    // The older pictures get a turn on every run, after the stories are saved.
    expect(src).toMatch(/archiveOldArticles\(\);[\s\S]{0,200}await copyNewsBacklog\(BACKLOG_TURN_MS\)\.catch/);
    // No source list: every story, video stories included, is copied before it is saved.
    expect(src).not.toMatch(/MIRROR_IMAGE_SOURCES/);
    expect(src).toMatch(/for \(const article of articles\) \{\s*const mirrored = await mirrorArticleImage\(article\);[\s\S]{0,300}await saveArticle\(article/);
    expect(src).toMatch(/await mirrorArticleImage\(video\);\s*const saved = await saveArticle\(video/);
  });
});
