/**
 * GET/POST /cron/trivia-pool-monitor
 *
 * Phase 49 (2026-05-05) pool health watchdog, measured on SERVABLE supply.
 *
 * Reports, per category and difficulty, how many questions the eligibility
 * system will actually serve (trivia_eligible_question_pool_v1: every reject
 * reason clear - reviewed, not failed, not quarantined, not reported, current
 * revision, supported rules version, quality above the policy threshold),
 * against the 1,500-per-category target and the 60-day floor.
 *
 * WHY NOT RAW ROWS (2026-11-30). The first version counted trivia_questions
 * rows. Raw rows include quarantined, failed, duplicate-alias and unreviewed
 * questions, so on 2026-11-29 it reported healthy (27,762 rows, every
 * category at 132-229% of target) while the servable pool was 7,425 and one
 * category had none. A watchdog that counts what cannot be served says
 * "healthy" right up to the day the game runs out of questions.
 *
 * Also reported: the review queue depth (trivia_review_queue_v1), the supply
 * waiting in front of eligibility. Any read error fails the run (HTTP 500);
 * it is never reported as a count of zero.
 *
 * Auth: /cron/* middleware chain (Bearer CRON_SECRET).
 */
import type { Context } from 'hono';
import { getSupabase } from '../lib/supabase.js';

export const ELIGIBLE_POOL_VIEW = 'trivia_eligible_question_pool_v1';
export const REVIEW_QUEUE_VIEW = 'trivia_review_queue_v1';
export const TARGET_PER_CATEGORY = 1500;
export const SIXTY_DAY_FLOOR = 1200; // 20 questions/day x 60 days
export const ALL_CATEGORIES = [
  'gto_theory', 'gto_scenarios', 'cash_game_situations', 'mtt_situations', 'icm_chip_ev',
  'poker_history', 'famous_hands', 'player_profiles', 'tournament_facts', 'rule_knowledge',
] as const;
const DIFFICULTY_SHARE = { easy: 0.2, medium: 0.5, hard: 0.3 } as const;
type Difficulty = keyof typeof DIFFICULTY_SHARE;
const DIFFICULTIES = Object.keys(DIFFICULTY_SHARE) as Difficulty[];

interface CategorySummary {
  eligible: number;
  easy: number;
  medium: number;
  hard: number;
  target_easy: number;
  target_medium: number;
  target_hard: number;
  progress_pct: number;
}

export async function triviaPoolMonitor(c: Context) {
  const startTs = Date.now();
  const sb = getSupabase();

  const countEligible = async (category: string, difficulty: Difficulty): Promise<number> => {
    const { count, error } = await sb
      .from(ELIGIBLE_POOL_VIEW)
      .select('question_id', { count: 'exact', head: true })
      .eq('category', category)
      .eq('difficulty', difficulty);
    if (error) throw new Error(`${ELIGIBLE_POOL_VIEW} ${category}/${difficulty}: ${error.message}`);
    if (typeof count !== 'number') throw new Error(`${ELIGIBLE_POOL_VIEW} ${category}/${difficulty}: no count returned`);
    return count;
  };

  try {
    const categories: Record<string, CategorySummary> = {};
    const warnings: string[] = [];
    let healthy = true;
    let total = 0;

    for (const cat of ALL_CATEGORIES) {
      const counts = { easy: 0, medium: 0, hard: 0 } as Record<Difficulty, number>;
      for (const diff of DIFFICULTIES) counts[diff] = await countEligible(cat, diff);
      const eligible = counts.easy + counts.medium + counts.hard;
      total += eligible;

      const target = (d: Difficulty) => Math.floor(TARGET_PER_CATEGORY * DIFFICULTY_SHARE[d]);
      categories[cat] = {
        eligible,
        easy: counts.easy,
        medium: counts.medium,
        hard: counts.hard,
        target_easy: target('easy'),
        target_medium: target('medium'),
        target_hard: target('hard'),
        progress_pct: Math.round((eligible / TARGET_PER_CATEGORY) * 100),
      };

      if (eligible < SIXTY_DAY_FLOOR) {
        warnings.push(`${cat}: only ${eligible} servable (below 60-day floor of ${SIXTY_DAY_FLOOR})`);
        healthy = false;
      }
      for (const diff of DIFFICULTIES) {
        if (counts[diff] < target(diff) * 0.6) warnings.push(`${cat}/${diff}: ${counts[diff]} servable (need ${target(diff)})`);
      }
    }

    const { count: queueCount, error: queueErr } = await sb
      .from(REVIEW_QUEUE_VIEW)
      .select('question_id', { count: 'exact', head: true });
    if (queueErr) throw new Error(`${REVIEW_QUEUE_VIEW}: ${queueErr.message}`);

    const targetTotal = ALL_CATEGORIES.length * TARGET_PER_CATEGORY;
    const summary = {
      measured_on: ELIGIBLE_POOL_VIEW,
      target_per_category: TARGET_PER_CATEGORY,
      sixty_day_floor: SIXTY_DAY_FLOOR,
      categories,
      warnings,
      healthy,
      total_eligible: total,
      target_total: targetTotal,
      overall_progress_pct: Math.round((total / targetTotal) * 100),
      review_queue: queueCount ?? null,
      elapsed_ms: Date.now() - startTs,
    };

    if (!healthy) {
      console.warn(`[trivia-pool-monitor] ${warnings.length} warnings: ${warnings.slice(0, 3).join('; ')}`);
    }

    // `healthy` at the top level too, so cron_execution_log's result keeps it.
    return c.json({ success: true, healthy, total_eligible: total, summary });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[trivia-pool-monitor] fatal:', msg);
    return c.json({ success: false, error: msg }, 500);
  }
}
