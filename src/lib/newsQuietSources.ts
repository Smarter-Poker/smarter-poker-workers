/**
 * Says so when a news source stops giving us stories.
 *
 * WHY (2026-12-18). A source that changes its page layout is not an error: the
 * run succeeds, finds nothing, and reports success. Its box simply ages. The
 * limits are each source's longest real gap over the 60 days to 2026-12-18
 * (36, 112, 42, 78, 220 and 158 hours) with room added. PokerStars Blog is
 * left out: its story pages were recorded as retired in World Hub #4329, so
 * its silence is not news.
 */
import { operationalEventKey, recordOperationalAlert } from './operationalAlerts.js';
import { resolveOpenOperationalAlerts } from './operationalAlertResolution.js';
import { getSupabase } from './supabase.js';

export const QUIET_ALERT_SOURCE = 'news-scraper';
export const QUIET_ALERT_NAME = 'NewsSourceQuiet';
export const QUIET_LIMIT_HOURS: Readonly<Record<string, number>> = {
  PokerNews: 48,
  CardPlayer: 72,
  'Poker.org': 144,
  Pokerfuse: 120,
  MSPT: 288,
  WSOP: 240,
};

export interface QuietSource { source: string; hours: number | null; limit: number }

export function quietSources(lastSeen: Record<string, string | null>, now: Date): QuietSource[] {
  return Object.entries(QUIET_LIMIT_HOURS).flatMap(([source, limit]) => {
    const seen = lastSeen[source];
    const hours = seen ? Math.floor((now.getTime() - new Date(seen).getTime()) / 3_600_000) : null;
    return hours === null || hours > limit ? [{ source, hours, limit }] : [];
  });
}

export async function checkQuietSources(now = new Date()): Promise<QuietSource[]> {
  const supabase = getSupabase();
  const lastSeen: Record<string, string | null> = {};
  await Promise.all(Object.keys(QUIET_LIMIT_HOURS).map(async (source) => {
    const { data, error } = await supabase
      .from('poker_news')
      .select('scraped_at')
      .eq('source_name', source)
      .order('scraped_at', { ascending: false })
      .limit(1);
    // An unreadable table proves nothing about the source.
    if (error) throw new Error(`quiet source read: ${error.message}`);
    lastSeen[source] = (data?.[0] as { scraped_at: string } | undefined)?.scraped_at ?? null;
  }));

  const quiet = quietSources(lastSeen, now);
  if (quiet.length === 0) {
    await resolveOpenOperationalAlerts({
      source: QUIET_ALERT_SOURCE,
      alertnames: [QUIET_ALERT_NAME],
      buildPayload: () => ({ summary: 'Every news source is giving us stories again' }),
    });
    return quiet;
  }
  await recordOperationalAlert({
    source: QUIET_ALERT_SOURCE,
    eventKey: operationalEventKey(QUIET_ALERT_NAME, now.toISOString().slice(0, 10)),
    alertname: QUIET_ALERT_NAME,
    status: 'firing',
    severity: 'warning',
    payload: {
      summary: `No new stories from ${quiet.map((q) => `${q.source} (${q.hours === null ? 'never seen' : `${q.hours} h, limit ${q.limit} h`})`).join(', ')}`,
      quiet,
      runbook: 'Workers: the scrape function for that source in src/routes/news-scraper.ts',
    },
  });
  return quiet;
}
