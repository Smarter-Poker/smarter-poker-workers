// LAW: EVERY PAGED HAND_HISTORY SCAN USES KEYSET CURSOR PAGINATION, NEVER OFFSET
// (2026-12-16, OpenClawJobStale: 15x /cron/anti-cheat-chip-dump 69-223s timeouts
// and 3x /cron/anti-cheat-bot-timing 12-90s timeouts on OFFSET scanPages).
//
// hand_history holds millions of rows with large JSONB columns (players, actions).
// OFFSET pagination (scanPages / pagedSelect / .range()) forces Postgres to walk
// and discard O(offset) tuples on every page, blowing past statement and worker
// timeouts. Keyset pagination over (created_at, id) with a plain index range
// predicate (.gte / .lte) and strict .or() tiebreaker executes in O(page).
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROUTES_DIR = dirname(fileURLToPath(import.meta.url));
const routeFiles = readdirSync(ROUTES_DIR)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
  .sort();

describe('hand_history keyset pagination law', () => {
  it('forbids OFFSET helpers (scanPages, pagedSelect, .range) in any route querying hand_history', () => {
    const handHistoryRoutes = routeFiles.filter((file) => {
      const src = readFileSync(join(ROUTES_DIR, file), 'utf8');
      return /\.from\(\s*['"]hand_history['"]\s*\)/.test(src);
    });
    expect(handHistoryRoutes.length).toBeGreaterThanOrEqual(3);

    for (const file of handHistoryRoutes) {
      const src = readFileSync(join(ROUTES_DIR, file), 'utf8');
      expect(src, `${file} must not import or call OFFSET scanPages on hand_history`).not.toMatch(
        /\bscanPages\b/,
      );
      expect(src, `${file} must not import or call OFFSET pagedSelect on hand_history`).not.toMatch(
        /\bpagedSelect\s*[<(]/,
      );
      expect(src, `${file} must not use OFFSET .range() on hand_history`).not.toMatch(
        /\.from\(\s*['"]hand_history['"]\s*\)[\s\S]{0,400}\.range\(/,
      );
    }
  });

  it('pins keyset pagination, explicit budgets, and index-cond bounds on chip-dump, bot-timing, and collusion routes', () => {
    for (const file of ['anti-cheat-chip-dump.ts', 'anti-cheat-bot-timing.ts', 'collusion-scan.ts']) {
      const src = readFileSync(join(ROUTES_DIR, file), 'utf8');
      expect(src, `${file} must use pagedSelectKeyset`).toMatch(/\bpagedSelectKeyset\s*</);
      expect(src, `${file} must pass budgetMs`).toMatch(/\bbudgetMs\s*:/);
      expect(src, `${file} must select id for tiebreaking`).toMatch(/\.select\([^)]*\bid\b[^)]*\)/);
      expect(src, `${file} must combine a plain index bound (.gte/.lte) with strict .or() tiebreaker`).toMatch(
        /\.or\([\s\S]*?created_at\.(gt|lt)\.[\s\S]*?id\.(gt|lt)\./,
      );
    }
  });
});
