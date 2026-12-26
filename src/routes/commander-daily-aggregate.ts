/**
 * GET/POST /cron/commander-daily-aggregate - RETIRED 2026-12-25.
 *
 * It filtered poker_venues on a column that does not exist, read the error as
 * "no active venues" and answered 200 every day without storing a row. Club
 * Commander stores its own finished days (runNightlyAnalyticsRollup, inside
 * /api/internal/cage-reconciliation). The route answers 410 so a caller that
 * is left finds out.
 */
import type { Context } from 'hono';

export function commanderDailyAggregate(c: Context) {
  return c.json(
    { error: 'Retired. Club Commander stores commander_analytics_daily in its nightly cage reconciliation.' },
    410,
  );
}
