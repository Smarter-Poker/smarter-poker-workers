/**
 * The trivia quality audit drains the database's review queue and nothing
 * else. These tests hold it to the contract that makes the cold answer
 * evidence rather than an echo:
 *
 *   - the model never sees the answer key, even if a claimed item carried one;
 *   - the job never writes trivia_questions (no quality_score of its own);
 *   - exactly one review is recorded per claimed item it worked, through
 *     trivia_record_question_review_v1, with model 'grok-3' and prompt
 *     'cold-answer/1';
 *   - an empty queue, a model outage and the request budget are reported
 *     honestly.
 *
 * The fake record function below plays the database: it holds the key the
 * job never sees and applies the same comparison the SQL function applies.
 */
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Args = Record<string, unknown>;
type Completion = { model?: string; choices: Array<{ message: { content: string | null } }> };

const fake = vi.hoisted(() => ({
  rpcCalls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
  tablesTouched: [] as string[],
  claim: null as unknown,
  keys: {} as Record<string, number>,
  grokCalls: [] as Array<{ body: Record<string, unknown>; options: unknown }>,
  grok: null as null | ((body: Record<string, unknown>) => Promise<unknown>),
  grokUnavailable: false,
  inFlight: 0,
  peakInFlight: 0,
}));

vi.mock('../lib/supabase.js', () => ({
  getSupabase: () => ({
    rpc(fn: string, args: Record<string, unknown>) {
      fake.rpcCalls.push({ fn, args });
      if (fn === 'trivia_claim_review_batch_v1') return Promise.resolve({ data: fake.claim, error: null });
      if (fn === 'trivia_record_question_review_v1') {
        // The database side: compares the two cold answers with the stored key.
        const ev = args.p_evidence as { answers?: Array<{ index: number; confidence: number | null }> };
        const key = fake.keys[String(args.p_question_id)];
        const a = ev.answers ?? [];
        let verdict = 'inconclusive';
        if (a.length === 2 && a[0]!.index === key && a[1]!.index === key) verdict = 'verified';
        else if (a.length === 2 && a[0]!.index === a[1]!.index && (a[0]!.confidence ?? 0) >= 0.6 && (a[1]!.confidence ?? 0) >= 0.6) verdict = 'failed';
        const effect = verdict === 'verified' ? 'verified' : verdict === 'failed' ? 'failed_demoted' : 'inconclusive_retry';
        return Promise.resolve({
          data: { success: true, duplicate: false, review_id: `rv-${String(args.p_question_id)}`, verdict, applied: verdict !== 'inconclusive', effect },
          error: null,
        });
      }
      return Promise.resolve({ data: null, error: { message: `unexpected rpc ${fn}` } });
    },
    from(table: string) {
      // The audit must never read or write a table directly. Every effect goes
      // through the review function.
      fake.tablesTouched.push(table);
      throw new Error(`trivia-quality-audit touched table ${table} directly`);
    },
  }),
}));

vi.mock('../lib/grok.js', () => ({
  getGrokClient: () => {
    if (fake.grokUnavailable) throw new Error('[grok] XAI_API_KEY not set');
    return {
      chat: {
        completions: {
          async create(body: Record<string, unknown>, options: unknown) {
            fake.grokCalls.push({ body, options });
            fake.inFlight += 1;
            fake.peakInFlight = Math.max(fake.peakInFlight, fake.inFlight);
            try {
              return await fake.grok!(body);
            } finally {
              fake.inFlight -= 1;
            }
          },
        },
      },
    };
  },
}));

import {
  buildColdAnswerRequest,
  runTriviaQualityAudit,
  triviaQualityAudit,
  type GrokLike,
  type SupabaseRpcLike,
} from './trivia-quality-audit.js';
import { getGrokClient } from '../lib/grok.js';
import { getSupabase } from '../lib/supabase.js';

const KEY_SENTINEL = 'EXPLANATION-SENTINEL-the-key-is-option-two';

/** A claimed item. The extra key fields simulate a leak the job must ignore. */
function item(n: number, question: string, options: string[], correct: number) {
  const question_id = `q-${n}`;
  fake.keys[question_id] = correct;
  return {
    position: n,
    question_id,
    revision_id: `r-${n}`,
    question,
    options,
    category: 'tournament_facts',
    difficulty: 'medium',
    correct_index: correct,
    explanation: KEY_SENTINEL,
  };
}

function batch(items: unknown[]) {
  return { success: true, empty: false, resumed: false, batch_id: 'batch-1', batch_no: 7, items };
}

const answer = (index: number, confidence = 0.9) => ({
  message: { content: JSON.stringify({ answer_index: index, confidence }) },
});

/** Answers keyed by question text, so the reply never depends on the key. */
function scriptedGrok(script: Record<string, Array<Completion | Error>>) {
  return async (body: Record<string, unknown>) => {
    const user = (body.messages as Array<{ role: string; content: string }>).find((m) => m.role === 'user')!.content;
    const q = Object.keys(script).find((k) => user.includes(`QUESTION: ${k}\n`));
    if (!q) throw new Error(`no script for prompt: ${user}`);
    const next = script[q]!.shift();
    if (!next) throw new Error(`script exhausted for ${q}`);
    if (next instanceof Error) throw next;
    return next;
  };
}

async function callHandler() {
  const app = new Hono();
  app.post('/cron/trivia-quality-audit', triviaQualityAudit);
  const res = await app.request('/cron/trivia-quality-audit', { method: 'POST' });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const records = () => fake.rpcCalls.filter((c) => c.fn === 'trivia_record_question_review_v1');
const claims = () => fake.rpcCalls.filter((c) => c.fn === 'trivia_claim_review_batch_v1');

beforeEach(() => {
  fake.rpcCalls = [];
  fake.tablesTouched = [];
  fake.claim = null;
  fake.keys = {};
  fake.grokCalls = [];
  fake.grok = null;
  fake.grokUnavailable = false;
  fake.inFlight = 0;
  fake.peakInFlight = 0;
});

describe('trivia quality audit drains the review queue', () => {
  it('records exactly one grok-3 cold-answer review per claimed item and never writes a table', async () => {
    const opts = ['1970', '1971', '1972', '1973'];
    fake.claim = batch([
      item(1, 'First WSOP year?', opts, 0),
      item(2, 'Year of the first televised hole-card cam?', opts, 2),
      item(3, 'Year Moneymaker won?', opts, 3),
    ]);
    fake.grok = scriptedGrok({
      'First WSOP year?': [{ model: 'grok-3', choices: [answer(0), answer(0)] }], // matches key -> verified
      'Year of the first televised hole-card cam?': [{ model: 'grok-3', choices: [answer(1), answer(1)] }], // agree against key -> failed
      'Year Moneymaker won?': [{ model: 'grok-3', choices: [answer(3), answer(1)] }], // split -> inconclusive
    });

    const { status, body } = await callHandler();

    expect(status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      empty_queue: false,
      claimed: 3,
      attempted: 3,
      reviewed: 3,
      verified: 1,
      failed: 1,
      inconclusive: 1,
      api_errors: 0,
      record_errors: 0,
      not_attempted: 0,
      model: 'grok-3',
      prompt_version: 'cold-answer/1',
      batch_no: 7,
    });

    expect(claims()).toHaveLength(1);
    expect(claims()[0]!.args).toEqual({
      p_reviewer: 'workers/trivia-quality-audit',
      p_size: 200,
      p_lease_seconds: 900,
    });

    // Exactly one review per claimed item, matching ids, grok-3, cold-answer/1.
    const recs = records();
    expect(recs).toHaveLength(3);
    expect(recs.map((r) => r.args.p_question_id).sort()).toEqual(['q-1', 'q-2', 'q-3']);
    for (const r of recs) {
      const n = String(r.args.p_question_id).slice(2);
      expect(r.args).toMatchObject({
        p_batch_id: 'batch-1',
        p_revision_id: `r-${n}`,
        p_reviewer: 'workers/trivia-quality-audit',
        p_reviewer_kind: 'model',
        p_model: 'grok-3',
        p_prompt_version: 'cold-answer/1',
      });
      const ev = r.args.p_evidence as Args;
      expect(Array.isArray(ev.answers)).toBe(true);
      expect((ev.answers as unknown[]).length).toBe(2);
      // The evidence carries the model's answers, never the key.
      expect(JSON.stringify(ev)).not.toContain('correct_index');
      expect(JSON.stringify(ev)).not.toContain(KEY_SENTINEL);
    }

    // No table was touched: in particular trivia_questions.quality_score is
    // never written by this job.
    expect(fake.tablesTouched).toEqual([]);
    expect(fake.rpcCalls.every((c) => c.fn === 'trivia_claim_review_batch_v1' || c.fn === 'trivia_record_question_review_v1')).toBe(true);
  });

  it('never sends the answer key to the model, even when the claimed item carries one', async () => {
    const opts = ['Doyle Brunson', 'Phil Hellmuth', 'Johnny Chan', 'Stu Ungar'];
    fake.claim = batch([item(1, 'Who won in 1987 and 1988?', opts, 2)]);
    fake.grok = scriptedGrok({ 'Who won in 1987 and 1988?': [{ choices: [answer(2), answer(2)] }] });

    await callHandler();

    expect(fake.grokCalls).toHaveLength(1);
    const { body } = fake.grokCalls[0]!;
    const sent = JSON.stringify(body);
    expect(sent).not.toContain('correct_index');
    expect(sent).not.toContain('Marked correct');
    expect(sent).not.toContain(KEY_SENTINEL);
    // The request is exactly the cold-answer/1 prompt built from the question
    // text and options alone.
    expect(body).toEqual(buildColdAnswerRequest('Who won in 1987 and 1988?', opts, 2) as unknown as Args);
    expect(body).toMatchObject({ model: 'grok-3', n: 2, temperature: 0.5, response_format: { type: 'json_object' } });
  });

  it('reports an empty queue without calling the model or recording anything', async () => {
    fake.claim = { success: true, empty: true, items: [] };
    fake.grok = async () => {
      throw new Error('must not be called');
    };

    const { status, body } = await callHandler();

    expect(status).toBe(200);
    expect(body).toMatchObject({ success: true, empty_queue: true, claimed: 0, reviewed: 0, api_errors: 0 });
    expect(fake.grokCalls).toHaveLength(0);
    expect(records()).toHaveLength(0);
    expect(fake.tablesTouched).toEqual([]);
  });

  it('tops up once when fewer than two answers parse', async () => {
    const opts = ['A', 'B', 'C', 'D'];
    fake.claim = batch([item(1, 'Top-up question?', opts, 1)]);
    fake.grok = scriptedGrok({
      'Top-up question?': [
        { choices: [answer(1), { message: { content: 'not json' } }] },
        { choices: [answer(1)] },
      ],
    });

    const { body } = await callHandler();

    expect(fake.grokCalls.map((c) => c.body.n)).toEqual([2, 1]);
    expect(records()).toHaveLength(1);
    const ev = records()[0]!.args.p_evidence as Args;
    expect(ev).toMatchObject({ top_up: true, unparsed: 1 });
    expect(ev.answers).toEqual([
      { index: 1, confidence: 0.9 },
      { index: 1, confidence: 0.9 },
    ]);
    expect(body).toMatchObject({ verified: 1, reviewed: 1 });
  });

  it('does not record a review for a model outage, and fails a run that recorded nothing', async () => {
    const opts = ['A', 'B', 'C', 'D'];
    fake.claim = batch([item(1, 'Outage one?', opts, 0), item(2, 'Outage two?', opts, 1)]);
    fake.grok = scriptedGrok({
      'Outage one?': [new Error('503 upstream unavailable')],
      'Outage two?': [new Error('503 upstream unavailable')],
    });

    const { status, body } = await callHandler();

    expect(status).toBe(502);
    expect(body).toMatchObject({ success: false, claimed: 2, attempted: 2, reviewed: 0, api_errors: 2 });
    expect(String(body.first_api_error)).toContain('503 upstream unavailable');
    // An outage is not evidence about a question: nothing was recorded, so it
    // cannot count towards the three-inconclusive demotion.
    expect(records()).toHaveLength(0);
  });

  it('keeps about five items in flight', async () => {
    const opts = ['A', 'B', 'C', 'D'];
    const items = Array.from({ length: 12 }, (_, i) => item(i + 1, `Parallel ${i + 1}?`, opts, 0));
    fake.claim = batch(items);
    fake.grok = async () => {
      await new Promise((r) => setTimeout(r, 5));
      return { choices: [answer(0), answer(0)] };
    };

    const { body } = await callHandler();

    expect(body).toMatchObject({ claimed: 12, reviewed: 12, verified: 12 });
    expect(records()).toHaveLength(12);
    expect(fake.peakInFlight).toBe(5);
  });

  it('refuses to claim a batch when the model client is unavailable', async () => {
    fake.grokUnavailable = true;
    fake.claim = batch([]);

    const { status, body } = await callHandler();

    expect(status).toBe(500);
    expect(body.success).toBe(false);
    expect(claims()).toHaveLength(0);
  });
});

describe('trivia quality audit request budget', () => {
  it('stops starting items at the budget and leaves the rest in the batch', async () => {
    const opts = ['A', 'B', 'C', 'D'];
    fake.claim = batch(Array.from({ length: 20 }, (_, i) => item(i + 1, `Budget ${i + 1}?`, opts, 0)));
    // Each model call advances a fake clock by 10 s.
    let clock = 0;
    fake.grok = async () => {
      clock += 10_000;
      return { choices: [answer(0), answer(0)] };
    };

    const result = await runTriviaQualityAudit({
      sb: getSupabase() as unknown as SupabaseRpcLike,
      grok: getGrokClient() as unknown as GrokLike,
      now: () => clock,
      budgetMs: 40_000, // starts stop at 30 s (10 s start margin)
    });

    expect(result.success).toBe(true);
    expect(result.budget_exhausted).toBe(true);
    expect(result.attempted).toBeGreaterThan(0);
    expect(result.attempted).toBeLessThan(20);
    expect(result.not_attempted).toBe(20 - result.attempted);
    // Every item that was started was recorded exactly once; none of the rest.
    expect(records()).toHaveLength(result.attempted);
    expect(new Set(records().map((r) => r.args.p_question_id)).size).toBe(result.attempted);
  });

  it('aborts fast on invalid API key errors instead of hammering xAI for all 200 items', async () => {
    const opts = ['A', 'B', 'C', 'D'];
    fake.claim = batch(Array.from({ length: 50 }, (_, i) => item(i + 1, `Auth ${i + 1}?`, opts, 0)));
    fake.grok = async () => {
      throw new Error('400 "Incorrect API key provided. You can obtain an API key from https://console.x.ai."');
    };

    const { status, body } = await callHandler();

    expect(status).toBe(502);
    expect(body.success).toBe(false);
    // At most the initial CONCURRENCY (5) in-flight lanes should ever fire before aborting.
    expect(body.attempted).toBeLessThanOrEqual(5);
    expect(body.not_attempted).toBe(50 - Number(body.attempted));
    expect(records()).toHaveLength(0);
  });
});
