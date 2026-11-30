/**
 * Nothing under src/ may choose trivia questions by their `source` label.
 *
 * The daily quality audit selected `source IN ('grok-3-mini','grok-3')`. From
 * 2026-08-02 the only writer (World Hub's generate-trivia cron, 82ea63ff7d)
 * labelled its rows 'cron-generate:grok-3-mini', so the audit matched one
 * leftover row for months, errored on it every day and reported success. A
 * label is a writer's implementation detail; what needs review is decided by
 * the database's review queue and what may be served by the eligibility view.
 *
 * This scans every source file for a trivia_questions query whose chain
 * filters on `source`.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const THIS_FILE = fileURLToPath(import.meta.url);

const FROM_TRIVIA_QUESTIONS = /\.from\(\s*['"`]trivia_questions['"`]\s*\)/g;
const SOURCE_FILTER = /\.(?:in|eq|neq|like|ilike|not|filter|contains)\(\s*['"`]source['"`]|\.or\(\s*['"`][^'"`]*\bsource\./;

/** The query chain that starts at each `.from('trivia_questions')`: up to the statement end or the next `.from(`. */
function sourceLabelSelects(text: string): string[] {
  const hits: string[] = [];
  for (const match of text.matchAll(FROM_TRIVIA_QUESTIONS)) {
    const start = match.index ?? 0;
    const rest = text.slice(start + match[0].length);
    const nextFrom = rest.search(/\.from\(/);
    const semi = rest.indexOf(';');
    const cut = [nextFrom, semi, 2000].filter((n) => n >= 0).reduce((a, b) => Math.min(a, b));
    const chain = match[0] + rest.slice(0, cut);
    if (SOURCE_FILTER.test(chain)) hits.push(chain.replace(/\s+/g, ' ').slice(0, 160));
  }
  return hits;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(?:ts|js|mjs)$/.test(name) && path !== THIS_FILE) out.push(path);
  }
  return out;
}

describe('no trivia_questions query selects by source label', () => {
  it('detects the retired audit query shape', () => {
    const retired = [
      "const { data } = await sb",
      "  .from('trivia_questions')",
      "  .select('id, question, options')",
      "  .in('source', ['grok-3-mini', 'grok-3'])",
      "  .is('last_audited_at', null);",
    ].join('\n');
    expect(sourceLabelSelects(retired)).toHaveLength(1);
    expect(sourceLabelSelects("sb.from('trivia_questions').select('id').eq('source', 'x');")).toHaveLength(1);
    // A source filter on another table is not this guard's business.
    expect(sourceLabelSelects("sb.from('trivia_questions').select('id'); sb.from('sports_clips').in('source', s);")).toEqual([]);
  });

  it('finds none anywhere under src/', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      for (const hit of sourceLabelSelects(readFileSync(file, 'utf8'))) offenders.push(`${relative(SRC, file)}: ${hit}`);
    }
    expect(offenders).toEqual([]);
  });
});
