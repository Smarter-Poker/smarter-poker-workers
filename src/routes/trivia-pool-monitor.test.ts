/**
 * The pool monitor measures SERVABLE supply: trivia_eligible_question_pool_v1,
 * per category and difficulty. On 2026-11-29 the raw-row version reported
 * healthy (27,762 rows) while 7,425 questions were servable and one category
 * had none. These tests pin it to the eligible view and to honest failure.
 */
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
interface MonitorBody {
  success: boolean;
  healthy?: boolean;
  total_eligible?: number;
  error?: string;
  summary: {
    measured_on: string;
    review_queue: number | null;
    warnings: string[];
    categories: Record<string, Record<string, number>>;
  };
}

const fake = vi.hoisted(() => ({
  views: {} as Record<string, Array<Record<string, unknown>>>,
  tablesRead: [] as string[],
  failTable: null as string | null,
}));

vi.mock('../lib/supabase.js', () => ({
  getSupabase: () => ({
    from(table: string) {
      fake.tablesRead.push(table);
      const filters: Array<(row: Record<string, unknown>) => boolean> = [];
      const builder = {
        select: (_cols: string, opts?: { count?: string; head?: boolean }) => {
          if (opts?.count !== 'exact' || opts?.head !== true) throw new Error('monitor must use head counts');
          return builder;
        },
        eq: (column: string, value: unknown) => {
          filters.push((row) => row[column] === value);
          return builder;
        },
        then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
          if (fake.failTable === table) {
            return Promise.resolve({ count: null, data: null, error: { message: `${table} read failed` } }).then(resolve, reject);
          }
          const count = (fake.views[table] ?? []).filter((row) => filters.every((f) => f(row))).length;
          return Promise.resolve({ count, data: null, error: null }).then(resolve, reject);
        },
      };
      return builder;
    },
  }),
}));

import { ALL_CATEGORIES, ELIGIBLE_POOL_VIEW, REVIEW_QUEUE_VIEW, triviaPoolMonitor } from './trivia-pool-monitor.js';

function rows(category: string, difficulty: string, n: number): Row[] {
  return Array.from({ length: n }, (_, i) => ({ question_id: `${category}-${difficulty}-${i}`, category, difficulty }));
}

async function callMonitor() {
  const app = new Hono();
  app.post('/cron/trivia-pool-monitor', triviaPoolMonitor);
  const res = await app.request('/cron/trivia-pool-monitor', { method: 'POST' });
  return { status: res.status, body: (await res.json()) as MonitorBody };
}

beforeEach(() => {
  fake.views = {};
  fake.tablesRead = [];
  fake.failTable = null;
});

describe('trivia pool monitor', () => {
  it('reads only the eligible pool view (and the review queue), never raw trivia_questions', async () => {
    fake.views[ELIGIBLE_POOL_VIEW] = [...rows('rule_knowledge', 'easy', 3), ...rows('rule_knowledge', 'hard', 2)];
    fake.views[REVIEW_QUEUE_VIEW] = rows('tournament_facts', 'medium', 4);
    // Raw rows that are NOT servable. If the monitor counted them it would
    // report a healthy pool.
    fake.views.trivia_questions = ALL_CATEGORIES.flatMap((c) => rows(c, 'medium', 5000));

    const { status, body } = await callMonitor();

    expect(status).toBe(200);
    expect(fake.tablesRead).not.toContain('trivia_questions');
    expect(new Set(fake.tablesRead)).toEqual(new Set([ELIGIBLE_POOL_VIEW, REVIEW_QUEUE_VIEW]));
    // One head count per category and difficulty.
    expect(fake.tablesRead.filter((t) => t === ELIGIBLE_POOL_VIEW)).toHaveLength(ALL_CATEGORIES.length * 3);

    expect(body.success).toBe(true);
    expect(body.healthy).toBe(false);
    expect(body.total_eligible).toBe(5);
    expect(body.summary.measured_on).toBe(ELIGIBLE_POOL_VIEW);
    expect(body.summary.review_queue).toBe(4);
    expect(body.summary.categories.rule_knowledge).toMatchObject({ eligible: 5, easy: 3, medium: 0, hard: 2 });
    expect(body.summary.categories.gto_scenarios).toMatchObject({ eligible: 0 });
    expect(body.summary.warnings.join(' ')).toContain('gto_scenarios: only 0 servable');
  });

  it('is healthy only when every category clears the floor and every difficulty its share', async () => {
    fake.views[ELIGIBLE_POOL_VIEW] = ALL_CATEGORIES.flatMap((c) => [
      ...rows(c, 'easy', 300),
      ...rows(c, 'medium', 750),
      ...rows(c, 'hard', 450),
    ]);

    const { body } = await callMonitor();

    expect(body.healthy).toBe(true);
    expect(body.summary.warnings).toEqual([]);
    expect(body.total_eligible).toBe(ALL_CATEGORIES.length * 1500);
  });

  it('fails the run on a read error instead of reporting zero questions', async () => {
    fake.failTable = ELIGIBLE_POOL_VIEW;

    const { status, body } = await callMonitor();

    expect(status).toBe(500);
    expect(body.success).toBe(false);
    expect(String(body.error)).toContain(ELIGIBLE_POOL_VIEW);
  });
});
