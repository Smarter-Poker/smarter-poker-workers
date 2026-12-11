#!/usr/bin/env node
// Every GitHub Action this repository runs is pinned to a full commit SHA
// (supply-chain hardening, 2026-12-11).
//
// A tag such as `actions/checkout@v4` is a mutable pointer: whoever controls
// the action's repository (or steals its maintainer's token) can move the tag
// to new code, and the next run of every workflow here executes it with this
// repository's secrets and GITHUB_TOKEN. That is what happened to
// tj-actions/changed-files in March 2025. A 40-character commit SHA cannot be
// moved. The trailing `# vX.Y.Z` comment records which release the SHA is, so
// a human (or Dependabot/pinact) can bump it deliberately.
//
// Allowed:
//   uses: ./.github/actions/foo                 (local action, same commit)
//   uses: owner/repo[/path]@<40 hex> # v1.2.3   (pinned, version named)
//   uses: docker://image@sha256:<64 hex>        (pinned image digest)
// Everything else fails.
//
// A workflow another lane owns alone (Club Arena's release-custody files) may
// be listed in .github/actions-pin-pending.json with the reason it waits. That
// list only shrinks: a listed file that is fully pinned, or no longer exists,
// fails the check until it is removed from the list.
//
// Exit codes (CLAUDE.md 10.86: "I could not tell" has its own name):
//   0  every `uses:` is pinned
//   1  at least one `uses:` is not pinned (each one is listed)
//   2  could not tell: no .github directory or a file could not be read
//
// Usage: node scripts/ci/check-actions-pinned.mjs [repo-root]

import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const USES = /^\s*(?:-\s+)?uses:\s*(.*)$/;
const SHA_REF = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}$/;
const DOCKER_DIGEST = /^docker:\/\/[^\s@]+@sha256:[0-9a-f]{64}$/;
const VERSION_COMMENT = /^#\s*v?\d+(?:\.\d+)*\S*/;

export function classifyUses(raw) {
  // raw is everything after `uses:` on the line.
  let rest = raw.trim();
  let comment = '';
  const hash = rest.search(/\s#/);
  if (hash !== -1) {
    comment = rest.slice(hash).trim();
    rest = rest.slice(0, hash).trim();
  }
  const ref = rest.replace(/^(['"])(.*)\1$/, '$2');
  if (ref.startsWith('./')) return { ok: true, ref };
  if (ref.startsWith('docker://')) {
    return DOCKER_DIGEST.test(ref)
      ? { ok: true, ref }
      : { ok: false, ref, why: 'docker image is not pinned to an @sha256: digest' };
  }
  if (!SHA_REF.test(ref)) {
    return { ok: false, ref, why: 'not pinned to a full 40-character commit SHA' };
  }
  if (!VERSION_COMMENT.test(comment)) {
    return { ok: false, ref, why: 'pinned, but missing the trailing "# vX.Y.Z" version comment' };
  }
  return { ok: true, ref };
}

export function scanText(text) {
  const findings = [];
  let count = 0;
  text.split('\n').forEach((line, i) => {
    const m = USES.exec(line);
    if (!m) return;
    count += 1;
    const verdict = classifyUses(m[1]);
    if (!verdict.ok) findings.push({ line: i + 1, ref: verdict.ref, why: verdict.why });
  });
  return { count, findings };
}

function walk(dir, out) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.ya?ml$/.test(name)) out.push(p);
  }
  return out;
}

export const PENDING_FILE = '.github/actions-pin-pending.json';

export function readPending(root) {
  const p = join(root, PENDING_FILE);
  if (!existsSync(p)) return {};
  const doc = JSON.parse(readFileSync(p, 'utf8'));
  if (!doc || typeof doc.files !== 'object' || Array.isArray(doc.files)) {
    throw new Error(`${PENDING_FILE} must hold a "files" object of path -> reason`);
  }
  return doc.files;
}

export function scanRepo(root) {
  const gh = join(root, '.github');
  if (!existsSync(gh)) return { unknown: `no .github directory under ${root}` };
  const pending = readPending(root);
  const files = walk(gh, []);
  const violations = [];
  const waiting = [];
  let total = 0;
  const seenPending = new Set();
  for (const f of files) {
    const rel = relative(root, f).split('\\').join('/');
    const { count, findings } = scanText(readFileSync(f, 'utf8'));
    total += count;
    if (Object.hasOwn(pending, rel)) {
      seenPending.add(rel);
      if (findings.length === 0) {
        violations.push({ file: rel, line: 1, ref: PENDING_FILE, why: `fully pinned now: remove it from ${PENDING_FILE}` });
      } else waiting.push({ file: rel, count: findings.length });
      continue;
    }
    for (const v of findings) violations.push({ file: rel, ...v });
  }
  for (const rel of Object.keys(pending)) {
    if (!seenPending.has(rel)) violations.push({ file: PENDING_FILE, line: 1, ref: rel, why: 'listed as pending but not found under .github' });
  }
  return { files: files.length, total, violations, waiting };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const root = resolve(process.argv[2] || '.');
  let result;
  try {
    result = scanRepo(root);
  } catch (err) {
    console.error(`UNKNOWN: could not read the workflows: ${err.message}`);
    process.exit(2);
  }
  if (result.unknown) {
    console.error(`UNKNOWN: ${result.unknown}`);
    process.exit(2);
  }
  if (result.violations.length) {
    for (const v of result.violations) {
      console.error(`::error file=${v.file},line=${v.line}::${v.ref} is ${v.why}`);
    }
    console.error(
      `\n${result.violations.length} unpinned action reference(s). Pin each to the commit SHA of the release ` +
        'and name the release in a trailing comment, e.g.\n' +
        '  uses: actions/checkout@<40-char sha> # v4.4.0\n' +
        'Resolve a tag with: git ls-remote --tags https://github.com/<owner>/<repo> <tag> <tag>^{}'
    );
    process.exit(1);
  }
  for (const w of result.waiting) console.log(`pending (${PENDING_FILE}): ${w.file} has ${w.count} unpinned reference(s)`);
  console.log(
    `OK: ${result.total} action reference(s) in ${result.files} file(s), all pinned to a commit SHA` +
      (result.waiting.length ? ` except ${result.waiting.length} listed pending file(s).` : '.')
  );
}
