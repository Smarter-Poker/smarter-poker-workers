/**
 * LAW (2026-12-25): a direct insert names columns its table has.
 *
 * PostgREST answers an unknown column with 400 PGRST204 and writes nothing, and
 * supabase-js returns that as `error` instead of throwing, so a try/catch never
 * sees it. Every "mentioned you in a comment" notice and every charity schedule
 * audit row was lost that way. The lists are production's, read that day; a new
 * column goes here when a migration adds it.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SRC = resolve(__dirname, '..');
const TABLES: Record<string, { columns: string[]; required: string[] }> = {
  notifications: {
    columns: ['id', 'user_id', 'type', 'title', 'message', 'data', 'read', 'created_at', 'updated_at', 'is_read', 'action_url', 'metadata', 'actor_id', 'link', 'read_at'],
    required: ['user_id', 'type', 'title'],
  },
  data_audit_log: {
    columns: ['id', 'table_name', 'record_id', 'action', 'old_data', 'new_data', 'scrape_proof', 'batch_id', 'agent_id', 'created_at'],
    required: ['table_name', 'record_id', 'action'],
  },
};

/** What is wrong with each `.from('<table>').insert({...})` literal in a source. */
function faults(name: string, text: string): { seen: number; wrong: string[] } {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const wrong: string[] = [];
  let seen = 0;
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'insert' && node.arguments[0] && ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      const table = /\.from\(\s*['"](\w+)['"]\s*\)\s*$/.exec(node.expression.expression.getText(file))?.[1];
      const known = table ? TABLES[table] : undefined;
      if (known) {
        seen += 1;
        const row = node.arguments[0];
        const keys = row.properties.flatMap((p) => (p.name ? [p.name.getText(file)] : []));
        for (const key of keys) if (!known.columns.includes(key)) wrong.push(`${name}: ${table} has no ${key}`);
        if (keys.length === row.properties.length)
          for (const key of known.required) if (!keys.includes(key)) wrong.push(`${name}: ${table} needs ${key}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { seen, wrong };
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [path] : [];
  });
}

describe('direct inserts name real columns', () => {
  it('reads the two shapes that were lost', () => {
    expect(faults('x.ts', "db.from('notifications').insert({ user_id: u, type: 't', title: 'x', reference_id: p })").wrong)
      .toEqual(['x.ts: notifications has no reference_id']);
    expect(faults('x.ts', "db.from('data_audit_log').insert({ table_name: 't', action: 'a', details: d })").wrong)
      .toEqual(['x.ts: data_audit_log has no details', 'x.ts: data_audit_log needs record_id']);
  });

  it('every insert in the worker does', () => {
    const all = sources(SRC).map((path) => faults(path.slice(SRC.length + 1), readFileSync(path, 'utf8')));
    expect(all.reduce((n, f) => n + f.seen, 0)).toBeGreaterThanOrEqual(8);
    expect(all.flatMap((f) => f.wrong)).toEqual([]);
  });
});
