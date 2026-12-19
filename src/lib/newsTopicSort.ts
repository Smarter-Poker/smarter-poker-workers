/**
 * Gives every published story the topic its headline deserves.
 *
 * WHY (2026-12-18). Stories saved before topics existed all carry their
 * source's label, so Legal, Players, Online and Results were empty beyond the
 * last few days. This reads every headline and writes only where the label is
 * wrong: thousands of rows once, then nothing until the rules change.
 *
 * A story whose article was read (the `timed` tag) keeps the topic it got from
 * the text, and our own stories keep the one their author chose.
 */
import { topicFromHeadline, type NewsTopic } from './newsTopics.js';
import { TIMED_TAG } from './newsSummaries.js';
import { getSupabase } from './supabase.js';

const PAGE = 1000;
const MAX_PAGES = 20;
const WRITE = 100;

interface Row { id: string; title: string; category: string | null; source_name: string | null }

export function topicChanges(rows: readonly Row[]): Map<NewsTopic, string[]> {
  const changes = new Map<NewsTopic, string[]>();
  for (const row of rows) {
    const topic = topicFromHeadline(row.title, row.category ?? 'news');
    if (topic !== row.category) changes.set(topic, [...(changes.get(topic) ?? []), row.id]);
  }
  return changes;
}

/** Returns how many stories moved. */
export async function sortStoriesByTopic(): Promise<number> {
  const supabase = getSupabase();
  const rows: Row[] = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const { data, error } = await supabase
      .from('poker_news')
      .select('id, title, category, source_name')
      .eq('is_published', true)
      .neq('source_name', 'Smarter.Poker')
      .not('tags', 'cs', `{${TIMED_TAG}}`)
      .order('id')
      .range(page * PAGE, page * PAGE + PAGE - 1);
    if (error) throw new Error(`topic read: ${error.message}`);
    rows.push(...((data ?? []) as Row[]));
    if ((data ?? []).length < PAGE) break;
  }
  let moved = 0;
  for (const [topic, ids] of topicChanges(rows)) {
    for (let i = 0; i < ids.length; i += WRITE) {
      const batch = ids.slice(i, i + WRITE);
      const { error } = await supabase.from('poker_news').update({ category: topic }).in('id', batch);
      if (error) throw new Error(`topic write: ${error.message}`);
      moved += batch.length;
    }
  }
  return moved;
}
