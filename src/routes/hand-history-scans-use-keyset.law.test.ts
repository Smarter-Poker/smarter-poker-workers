// LAW: NO ROUTE EVER OFFSET-SCANS HAND_HISTORY; CHIP-DUMP & BOT-TIMING USE SQL RPCs,
// AND ANY REMAINING DIRECT HAND_HISTORY SCANNER USES KEYSET CURSOR PAGINATION.
// (2026-12-16, OpenClawJobStale: 15x /cron/anti-cheat-chip-dump 69-223s timeouts
// and 3x /cron/anti-cheat-bot-timing 12-90s timeouts; Wave 2 moved chip-dump and
// bot-timing aggregation into Postgres via detect_chip_dump_v1 / detect_bot_timing_v1).
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROUTES_DIR = dirname(fileURLToPath(import.meta.url));
const routeFiles = readdirSync(ROUTES_DIR)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
  .sort();

describe('hand_history keyset pagination & SQL RPC detector law', () => {
  it('forbids OFFSET helpers (scanPages, pagedSelect, .range) in any route querying hand_history', () => {
    const handHistoryRoutes = routeFiles.filter((file) => {
      const src = readFileSync(join(ROUTES_DIR, file), 'utf8');
      return /\.from\(\s*['"]hand_history['"]\s*\)/.test(src);
    });
    expect(handHistoryRoutes.length).toBeGreaterThanOrEqual(1);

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

  it('pins keyset pagination, explicit budgets, and index-cond bounds on direct hand_history route collusion-scan.ts', () => {
    const src = readFileSync(join(ROUTES_DIR, 'collusion-scan.ts'), 'utf8');
    expect(src, 'collusion-scan.ts must use pagedSelectKeyset').toMatch(/\bpagedSelectKeyset\s*</);
    expect(src, 'collusion-scan.ts must pass budgetMs').toMatch(/\bbudgetMs\s*:/);
    expect(src, 'collusion-scan.ts must select id for tiebreaking').toMatch(/\.select\([^)]*\bid\b[^)]*\)/);
    expect(src, 'collusion-scan.ts must combine a plain index bound (.gte/.lte) with strict .or() tiebreaker').toMatch(
      /\.or\([\s\S]*?created_at\.(gt|lt)\.[\s\S]*?id\.(gt|lt)\./,
    );
  });

  it('pins anti-cheat-chip-dump and anti-cheat-bot-timing to their Postgres RPCs with >30s RPC timeout client and forbids raw PostgREST hand_history paging', () => {
    const chipDumpSrc = readFileSync(join(ROUTES_DIR, 'anti-cheat-chip-dump.ts'), 'utf8');
    expect(chipDumpSrc).toMatch(/\.rpc\(\s*['"]detect_chip_dump_v1['"]/);
    expect(chipDumpSrc).toMatch(/getSupabaseWithTimeout\(\s*RPC_DEADLINE_MS\s*\)/);
    expect(chipDumpSrc).not.toMatch(/\.from\(\s*['"]hand_history['"]\s*\)/);

    const botTimingSrc = readFileSync(join(ROUTES_DIR, 'anti-cheat-bot-timing.ts'), 'utf8');
    expect(botTimingSrc).toMatch(/\.rpc\(\s*['"]detect_bot_timing_v2['"]/);
    expect(botTimingSrc).toMatch(/getSupabaseWithTimeout\(\s*RPC_DEADLINE_MS\s*\)/);
    expect(botTimingSrc).not.toMatch(/\.from\(\s*['"]hand_history['"]\s*\)/);
  });
});
