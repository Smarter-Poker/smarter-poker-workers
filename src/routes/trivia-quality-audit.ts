/**
 * GET/POST /cron/trivia-quality-audit
 *
 * Daily (Open Claw, 09:00 UTC) cold-answer screen over the trivia review
 * queue. It removes wrong questions from the backlog; it does not make a
 * question servable.
 *
 * WHAT IT DOES
 * ------------
 *   1. Claims one batch from the database's review queue with
 *      trivia_claim_review_batch_v1 (reviewer 'workers/trivia-quality-audit',
 *      up to 200 items, 900 s lease). The batch carries the question text and
 *      options and NOT the answer key.
 *   2. Asks grok-3 to answer each question cold, twice (n: 2, temperature
 *      0.5), with one top-up call when fewer than two answers parse.
 *   3. Hands both answers to trivia_record_question_review_v1 (prompt
 *      'cold-answer/1'). The DATABASE compares them with the stored key,
 *      writes the immutable review record and applies the verdict: both match
 *      the key -> verified; both agree with each other against the key at
 *      confidence >= 0.6 -> failed (demoted out of play); anything else ->
 *      inconclusive (the third inconclusive demotes).
 *
 * Since 20261130040500_trivia_eligibility_requires_full_review a 'verified'
 * cold answer no longer makes a question servable; that needs a full
 * 'human/1' review. This job is the screen in front of that review.
 *
 * WHAT IT NEVER DOES
 * ------------------
 *   - It never reads or sends the answer key. Only `question` and `options`
 *     from the claimed item reach the model, so agreement is evidence and not
 *     an echo.
 *   - It never writes trivia_questions (quality_score or anything else).
 *     Every effect goes through the review function, which is the only path
 *     that keeps the review history and the eligibility system honest.
 *   - It never selects questions by a `source` label. The pre-2026-11-30
 *     version of this job selected `source IN ('grok-3-mini','grok-3') AND
 *     last_audited_at IS NULL`. The only writer had labelled its rows
 *     'cron-generate:grok-3-mini' since 2026-08-02 (World Hub 82ea63ff7d), so
 *     for months every run touched the same single row and errored, while it
 *     reported success. The queue view decides what needs review; a label
 *     never does again (guarded by trivia-source-label-guard.test.ts).
 *   - It no longer writes trivia_quality_audits or trivia_category_health.
 *     The review record lives in trivia_question_reviews.
 *     trivia_question_review_history_v1 already unions BOTH tables, so a
 *     second row here would list every review twice, and that view maps every
 *     non-verified legacy row to 'failed', which would report an inconclusive
 *     answer as a failure.
 *
 * MODEL
 * -----
 * grok-3. The World Hub generator writes the questions with grok-3-mini and
 * its own Phase D cold-answers with grok-3-mini; a screen that uses the
 * writer's model shares the writer's blind spots, so this one does not.
 *
 * BUDGET
 * ------
 * The dispatcher's client timeout for this path is 120 s. The job stops
 * STARTING items at RUN_BUDGET_MS and returns its counts. Items it did not
 * reach stay in the claimed batch: a re-run inside the lease resumes the same
 * batch, and after the lease expires the queue offers them again. A model
 * call that fails (HTTP error, timeout) is NOT recorded as a review: an
 * outage is not evidence about a question and must not count towards the
 * three-inconclusive demotion. It is counted in api_errors and retried later.
 *
 * Auth: /cron/* middleware chain (Bearer CRON_SECRET + IP allowlist).
 */
import type { Context } from 'hono';
import { getSupabase } from '../lib/supabase.js';
import { getGrokClient } from '../lib/grok.js';
import { withDeadline } from '../lib/withDeadline.js';

export const REVIEWER = 'workers/trivia-quality-audit';
export const VERIFIER_MODEL = 'grok-3';
export const PROMPT_VERSION = 'cold-answer/1';
export const BATCH_SIZE = 200;
export const LEASE_SECONDS = 900;
export const CONCURRENCY = 5;
/** Stop starting new items after this long; the dispatcher waits 120 s. */
export const RUN_BUDGET_MS = 90_000;
/** Never start an item with less than this left in the budget. */
export const START_MARGIN_MS = 10_000;
export const GROK_TIMEOUT_MS = 15_000;
export const RPC_TIMEOUT_MS = 25_000;
const COLD_SAMPLES = 2;

// ─── Minimal client shapes (the real clients satisfy them; tests fake them) ──

export interface ColdAnswerRequest {
  model: string;
  messages: Array<{ role: 'system' | 'user'; content: string }>;
  response_format: { type: 'json_object' };
  temperature: number;
  max_tokens: number;
  n: number;
}

interface ColdAnswerCompletion {
  model?: string | null;
  choices?: Array<{ message?: { content?: string | null } | null } | null> | null;
  usage?: { prompt_tokens?: number | null; completion_tokens?: number | null } | null;
}

export interface GrokLike {
  chat: {
    completions: {
      create(
        body: ColdAnswerRequest,
        options?: { timeout?: number; maxRetries?: number },
      ): PromiseLike<ColdAnswerCompletion>;
    };
  };
}

interface RpcResult {
  data: unknown;
  error: { message: string } | null;
}

export interface SupabaseRpcLike {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<RpcResult>;
}

/** One claimed item, exactly as trivia_claim_review_batch_v1 returns it. No answer key. */
interface ClaimedItem {
  position: number;
  question_id: string;
  revision_id: string;
  question: string;
  options: unknown;
  category: string | null;
  difficulty: string | null;
}

interface ClaimedBatch {
  success: boolean;
  empty?: boolean;
  resumed?: boolean;
  batch_id?: string;
  batch_no?: number;
  items?: ClaimedItem[];
  error?: string;
}

interface RecordedReview {
  success: boolean;
  duplicate?: boolean;
  verdict?: string;
  effect?: string;
  error?: string;
}

export interface ColdAnswer {
  index: number;
  confidence: number | null;
}

// ─── Cold answer ─────────────────────────────────────────────────────────────

/**
 * The 'cold-answer/1' prompt, identical in wording to the World Hub
 * generator's coldAnswerQuestion so the prompt version means one thing.
 * Built from the question text and options ONLY.
 */
export function buildColdAnswerRequest(question: string, options: string[], n: number): ColdAnswerRequest {
  return {
    model: VERIFIER_MODEL,
    messages: [
      {
        role: 'system',
        content:
          'You are a poker expert answering a multiple-choice trivia question cold. ' +
          'Output ONLY valid JSON, never markdown, never commentary.',
      },
      {
        role: 'user',
        content:
          `Answer this poker question. Reply ONLY with JSON {"answer_index":<0-3>,"confidence":<0-1>}.\n\n` +
          `QUESTION: ${question}\nOPTIONS:\n${options.map((o, i) => `${i}. ${o}`).join('\n')}`,
      },
    ],
    response_format: { type: 'json_object' },
    // Non-zero so the two samples are semi-independent; at 0 they would
    // always be identical and "both agree" would carry no extra signal.
    temperature: 0.5,
    max_tokens: 60,
    n,
  };
}

/** Parse one completion: {"answer_index": 0..optionCount-1, "confidence": 0..1}. */
export function parseColdAnswer(content: unknown, optionCount: number): ColdAnswer | null {
  if (typeof content !== 'string' || !content) return null;
  const cleaned = content.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const body = parsed as Record<string, unknown>;
  const idx = body.answer_index;
  if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= optionCount) return null;
  const raw = body.confidence;
  // Rounded to three places so it always serialises as plain decimal text,
  // which is the only form the review function's confidence check accepts.
  const confidence =
    typeof raw === 'number' && Number.isFinite(raw) ? Math.round(Math.max(0, Math.min(1, raw)) * 1000) / 1000 : null;
  return { index: idx, confidence };
}

function normaliseOptions(options: unknown): string[] | null {
  if (!Array.isArray(options) || options.length < 2 || options.length > 4) return null;
  if (!options.every((o) => typeof o === 'string')) return null;
  return options as string[];
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 160);
}

interface ColdAnswerOutcome {
  answers: ColdAnswer[];
  unparsed: number;
  toppedUp: boolean;
  apiError: string | null;
  modelVersion: string | null;
  promptTokens: number;
  completionTokens: number;
}

async function coldAnswer(grok: GrokLike, question: string, options: string[]): Promise<ColdAnswerOutcome> {
  const out: ColdAnswerOutcome = {
    answers: [],
    unparsed: 0,
    toppedUp: false,
    apiError: null,
    modelVersion: null,
    promptTokens: 0,
    completionTokens: 0,
  };
  const ask = async (n: number) => {
    const res = await withDeadline(
      grok.chat.completions.create(buildColdAnswerRequest(question, options, n), {
        timeout: GROK_TIMEOUT_MS,
        maxRetries: 0,
      }),
      GROK_TIMEOUT_MS + 5_000,
      `${VERIFIER_MODEL} cold answer`,
    );
    if (typeof res?.model === 'string' && res.model && !out.modelVersion) out.modelVersion = res.model.slice(0, 64);
    out.promptTokens += Number(res?.usage?.prompt_tokens) || 0;
    out.completionTokens += Number(res?.usage?.completion_tokens) || 0;
    for (const choice of res?.choices ?? []) {
      const parsed = parseColdAnswer(choice?.message?.content, options.length);
      if (parsed) out.answers.push(parsed);
      else out.unparsed += 1;
    }
  };
  try {
    await ask(COLD_SAMPLES);
    if (out.answers.length < COLD_SAMPLES) {
      out.toppedUp = true;
      await ask(COLD_SAMPLES - out.answers.length);
    }
  } catch (err) {
    out.apiError = errorText(err);
  }
  out.answers = out.answers.slice(0, COLD_SAMPLES);
  return out;
}

// ─── Run ─────────────────────────────────────────────────────────────────────

export interface AuditResult {
  success: boolean;
  reviewer: string;
  model: string;
  prompt_version: string;
  empty_queue: boolean;
  batch_id: string | null;
  batch_no: number | null;
  resumed: boolean;
  claimed: number;
  attempted: number;
  reviewed: number;
  verified: number;
  failed: number;
  inconclusive: number;
  invalid_structure: number;
  demoted: number;
  duplicates: number;
  api_errors: number;
  record_errors: number;
  not_attempted: number;
  budget_exhausted: boolean;
  first_api_error: string | null;
  first_record_error: string | null;
  tokens: { prompt: number; completion: number };
  elapsed_ms: number;
  error?: string;
}

export interface AuditDeps {
  sb: SupabaseRpcLike;
  grok: GrokLike;
  now?: () => number;
  budgetMs?: number;
}

export function isFatalAuthApiError(message: string): boolean {
  return /(?:incorrect|invalid)\s+api\s+key|\b(?:401|403)\b|unauthorized|forbidden|authentication\s+failed/i.test(
    message,
  );
}

export async function runTriviaQualityAudit(deps: AuditDeps): Promise<AuditResult> {
  const now = deps.now ?? Date.now;
  const started = now();
  const deadline = started + (deps.budgetMs ?? RUN_BUDGET_MS);
  const result: AuditResult = {
    success: false,
    reviewer: REVIEWER,
    model: VERIFIER_MODEL,
    prompt_version: PROMPT_VERSION,
    empty_queue: false,
    batch_id: null,
    batch_no: null,
    resumed: false,
    claimed: 0,
    attempted: 0,
    reviewed: 0,
    verified: 0,
    failed: 0,
    inconclusive: 0,
    invalid_structure: 0,
    demoted: 0,
    duplicates: 0,
    api_errors: 0,
    record_errors: 0,
    not_attempted: 0,
    budget_exhausted: false,
    first_api_error: null,
    first_record_error: null,
    tokens: { prompt: 0, completion: 0 },
    elapsed_ms: 0,
  };
  const finish = (): AuditResult => {
    result.elapsed_ms = now() - started;
    return result;
  };

  let claim: RpcResult;
  try {
    claim = await withDeadline(
      deps.sb.rpc('trivia_claim_review_batch_v1', {
        p_reviewer: REVIEWER,
        p_size: BATCH_SIZE,
        p_lease_seconds: LEASE_SECONDS,
      }),
      RPC_TIMEOUT_MS,
      'trivia_claim_review_batch_v1',
    );
  } catch (err) {
    result.error = `review queue claim failed: ${errorText(err)}`;
    return finish();
  }
  const batch = claim.data as ClaimedBatch | null;
  if (claim.error || !batch || batch.success !== true) {
    result.error = `review queue claim failed: ${claim.error?.message || batch?.error || 'no batch returned'}`;
    return finish();
  }
  if (batch.empty === true) {
    result.success = true;
    result.empty_queue = true;
    return finish();
  }

  const items = Array.isArray(batch.items) ? batch.items : [];
  result.batch_id = batch.batch_id ?? null;
  result.batch_no = batch.batch_no ?? null;
  result.resumed = batch.resumed === true;
  result.claimed = items.length;

  let fatalAuthAbort = false;

  const reviewOne = async (item: ClaimedItem) => {
    // Only the question text and the options are read from the item. The
    // claim does not return the key; this never asks for it either.
    const options = normaliseOptions(item.options);
    const cold: ColdAnswerOutcome = options
      ? await coldAnswer(deps.grok, String(item.question ?? ''), options)
      : { answers: [], unparsed: 0, toppedUp: false, apiError: null, modelVersion: null, promptTokens: 0, completionTokens: 0 };
    result.tokens.prompt += cold.promptTokens;
    result.tokens.completion += cold.completionTokens;
    if (cold.apiError) {
      result.api_errors += 1;
      result.first_api_error ??= cold.apiError;
      if (isFatalAuthApiError(cold.apiError)) {
        fatalAuthAbort = true;
      }
      return;
    }

    let rec: RpcResult;
    try {
      rec = await withDeadline(
        deps.sb.rpc('trivia_record_question_review_v1', {
          p_batch_id: result.batch_id,
          p_question_id: item.question_id,
          p_revision_id: item.revision_id,
          p_reviewer: REVIEWER,
          p_reviewer_kind: 'model',
          p_model: VERIFIER_MODEL,
          p_model_version: cold.modelVersion,
          p_prompt_version: PROMPT_VERSION,
          p_evidence: {
            answers: cold.answers,
            samples_requested: COLD_SAMPLES,
            unparsed: cold.unparsed,
            top_up: cold.toppedUp,
            ...(options ? {} : { malformed_options: true }),
          },
        }),
        RPC_TIMEOUT_MS,
        'trivia_record_question_review_v1',
      );
    } catch (err) {
      result.record_errors += 1;
      result.first_record_error ??= errorText(err);
      return;
    }
    const review = rec.data as RecordedReview | null;
    if (rec.error || !review || review.success !== true) {
      result.record_errors += 1;
      result.first_record_error ??= (rec.error?.message || review?.error || 'no review returned').slice(0, 160);
      return;
    }
    if (review.duplicate === true) {
      result.duplicates += 1;
      return;
    }
    result.reviewed += 1;
    if (review.verdict === 'verified') result.verified += 1;
    else if (review.verdict === 'failed') result.failed += 1;
    else if (review.verdict === 'invalid_structure') result.invalid_structure += 1;
    else result.inconclusive += 1;
    if (
      review.effect === 'failed_demoted' ||
      review.effect === 'inconclusive_limit_demoted' ||
      review.effect === 'quarantined_structure'
    ) {
      result.demoted += 1;
    }
  };

  // About CONCURRENCY items in flight. A lane stops taking items once the
  // budget is spent; anything not started stays in the batch for the lease.
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      if (fatalAuthAbort) {
        return;
      }
      if (now() > deadline - START_MARGIN_MS) {
        result.budget_exhausted = true;
        return;
      }
      const item = items[next];
      next += 1;
      if (!item) continue;
      result.attempted += 1;
      await reviewOne(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, lane));

  result.not_attempted = items.length - result.attempted;
  // Honest status: a run that attempted items and recorded none did not work,
  // whatever the reason (every model call failed, every record refused).
  result.success = result.attempted === 0 || result.reviewed + result.duplicates > 0;
  if (!result.success) {
    result.error = result.first_api_error
      ? `no review recorded: ${result.first_api_error}`
      : `no review recorded: ${result.first_record_error ?? 'unknown'}`;
  }
  return finish();
}

export async function triviaQualityAudit(c: Context) {
  let grok: GrokLike;
  try {
    grok = getGrokClient() as unknown as GrokLike;
  } catch (err) {
    // Do not claim a batch that cannot be worked.
    return c.json({ success: false, error: errorText(err) }, 500);
  }
  const result = await runTriviaQualityAudit({ sb: getSupabase() as unknown as SupabaseRpcLike, grok });
  console.log(
    `[trivia-quality-audit] batch ${result.batch_no ?? '-'}: claimed ${result.claimed}, reviewed ${result.reviewed} ` +
      `(verified ${result.verified}, failed ${result.failed}, inconclusive ${result.inconclusive}), ` +
      `api_errors ${result.api_errors}, record_errors ${result.record_errors}, not_attempted ${result.not_attempted}, ` +
      `empty_queue ${result.empty_queue}, ${result.elapsed_ms}ms`,
  );
  if (!result.success) return c.json(result, result.claimed > 0 ? 502 : 500);
  return c.json(result);
}
