#!/usr/bin/env node
// sensitive-paths-reviewed (agent guardrail, 2026-12-11).
//
// .github/CODEOWNERS is this repository's register of sensitive paths:
// migrations, auth, money (cashier, wallet, payout, rake, settlement),
// workflows and response headers. No owner is assigned there (review requests
// emailed the owner on every pull request; see the file's header), so nothing
// used to stop an agent's pull request from changing one of those paths with
// no word about what was checked. This check is that stop, and it needs no
// human: a pull request that touches a registered path must carry a filled
// "Security review:" section in its body naming what was checked.
//
// It cannot judge the review. It makes the author write one, in the record
// every later reader sees, and it says which sensitive paths were touched.
//
// Exit codes (CLAUDE.md 10.86): 0 pass or not applicable, 1 review missing,
// 2 could not tell (no CODEOWNERS, no diff, no body).
//
// In CI (pull_request): PR_BASE_SHA, PR_HEAD_SHA, PR_NUMBER, GITHUB_REPOSITORY,
// GITHUB_TOKEN (to re-read the body, so editing the body and re-running the job
// is enough) and PR_BODY (the event's copy, used if the re-read fails).
// Locally / in tests: --files <file with one path per line> --body <file>.
// Any event other than pull_request passes: the pull request already ran it.

import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIN_REVIEW_CHARS = 40;

/** CODEOWNERS pattern -> RegExp over repo-relative POSIX paths (gitignore subset). */
export function patternToRegExp(pattern) {
  let p = pattern.trim();
  const anchored = p.startsWith('/') || p.replace(/\/$/, '').includes('/');
  p = p.replace(/^\//, '');
  const dirOnly = p.endsWith('/');
  p = p.replace(/\/$/, '');
  let re = '';
  for (let i = 0; i < p.length; i += 1) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        const slash = p[i + 2] === '/';
        re += slash ? '(?:.*/)?' : '.*';
        i += slash ? 2 : 1;
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  const prefix = anchored ? '^' : '^(?:.*/)?';
  // A pattern names a file or a directory; a directory covers everything under it.
  const suffix = dirOnly ? '/.*$' : '(?:/.*)?$';
  return new RegExp(prefix + re + suffix);
}

/** Sensitive patterns from CODEOWNERS text. A bare catch-all (`*`, `**`, `/**`) is not a register entry. */
export function parseCodeowners(text) {
  const out = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s#.*$/, '').trim();
    if (!line || line.startsWith('#')) continue;
    const pattern = line.split(/\s+/)[0];
    if (['*', '**', '/*', '/**'].includes(pattern)) continue;
    out.push({ pattern, re: patternToRegExp(pattern) });
  }
  return out;
}

export function sensitiveTouches(files, patterns) {
  const hits = [];
  for (const f of files) {
    const p = patterns.find((x) => x.re.test(f));
    if (p) hits.push({ file: f, pattern: p.pattern });
  }
  return hits;
}

/** The text of the "Security review:" section, comments removed, or null when absent. */
export function securityReviewText(body) {
  if (typeof body !== 'string') return null;
  const text = body.replace(/<!--[\s\S]*?-->/g, '').replace(/\r/g, '');
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^\s*(?:#{1,6}\s*)?\**\s*security review\b\s*:?\**\s*:?/i.test(l));
  if (start === -1) return null;
  const first = lines[start].replace(/^\s*(?:#{1,6}\s*)?\**\s*security review\b\s*:?\**\s*:?/i, '');
  const rest = [];
  for (const l of lines.slice(start + 1)) {
    if (/^\s*#{1,6}\s/.test(l)) break;
    rest.push(l);
  }
  return [first, ...rest].join('\n').trim();
}

const PLACEHOLDER = /^(?:n\/?a|none|no|todo|tbd|tba|not applicable|nothing|-+|\.+|x|\[ \]|see above)\.?$/i;

export function reviewIsFilled(text) {
  if (text == null) return { ok: false, why: 'the pull request body has no "Security review:" section' };
  const compact = text.replace(/[\s*_`>-]+/g, ' ').trim();
  if (!compact || PLACEHOLDER.test(compact)) {
    return { ok: false, why: 'the "Security review:" section is empty or a placeholder' };
  }
  const letters = compact.replace(/[^A-Za-z0-9]/g, '');
  if (letters.length < MIN_REVIEW_CHARS) {
    return {
      ok: false,
      why: `the "Security review:" section is too short to name what was checked (${letters.length} < ${MIN_REVIEW_CHARS} letters/digits)`,
    };
  }
  return { ok: true };
}

export function evaluate({ files, body, codeowners }) {
  const patterns = parseCodeowners(codeowners);
  if (!patterns.length) return { verdict: 'unknown', why: 'CODEOWNERS lists no sensitive paths' };
  const hits = sensitiveTouches(files, patterns);
  if (!hits.length) return { verdict: 'pass', hits, why: 'no sensitive path touched' };
  const r = reviewIsFilled(securityReviewText(body));
  return r.ok ? { verdict: 'pass', hits, why: 'security review present' } : { verdict: 'fail', hits, why: r.why };
}

async function readBody() {
  const { GITHUB_TOKEN, GITHUB_REPOSITORY, PR_NUMBER, PR_BODY } = process.env;
  if (GITHUB_TOKEN && GITHUB_REPOSITORY && /^\d+$/.test(PR_NUMBER || '')) {
    try {
      const res = await fetch(`https://api.github.com/repos/${GITHUB_REPOSITORY}/pulls/${PR_NUMBER}`, {
        headers: { Authorization: `Bearer ${GITHUB_TOKEN}`, Accept: 'application/vnd.github+json' },
      });
      if (res.ok) {
        const pr = await res.json();
        return { body: pr.body ?? '', source: 'live pull request' };
      }
      console.log(`note: could not re-read the pull request (HTTP ${res.status}); using the event's copy of the body`);
    } catch (err) {
      console.log(`note: could not re-read the pull request (${err.message}); using the event's copy of the body`);
    }
  }
  if (PR_BODY !== undefined) return { body: PR_BODY, source: 'event payload' };
  return null;
}

function changedFiles(base, head) {
  // --no-renames: a rename is its old path deleted and its new path added, so both
  // are checked, and git needs no blob contents (partial clones stay lazy).
  const out = execFileSync('git', ['diff', '--name-status', '--no-renames', `${base}...${head}`], { encoding: 'utf8', maxBuffer: 1 << 28 });
  const files = new Set();
  for (const line of out.split('\n').filter(Boolean)) {
    const parts = line.split('\t');
    for (const p of parts.slice(1)) files.add(p);
  }
  return [...files];
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const i = args.indexOf(name);
    return i === -1 ? undefined : args[i + 1];
  };
  const codeownersPath = opt('--codeowners') || '.github/CODEOWNERS';
  const local = opt('--files') !== undefined;
  const event = process.env.GITHUB_EVENT_NAME;
  if (!local && event && event !== 'pull_request' && event !== 'pull_request_target') {
    console.log(`sensitive-paths-reviewed: not applicable to a ${event} event (the pull request ran it)`);
    process.exit(0);
  }
  if (!existsSync(codeownersPath)) {
    console.error(`UNKNOWN: ${codeownersPath} not found`);
    process.exit(2);
  }
  let files;
  let body;
  try {
    if (local) {
      files = readFileSync(opt('--files'), 'utf8').split('\n').map((s) => s.trim()).filter(Boolean);
      body = opt('--body') ? readFileSync(opt('--body'), 'utf8') : '';
    } else {
      const { PR_BASE_SHA, PR_HEAD_SHA } = process.env;
      if (!/^[0-9a-f]{40}$/.test(PR_BASE_SHA || '') || !/^[0-9a-f]{40}$/.test(PR_HEAD_SHA || '')) {
        console.error('UNKNOWN: PR_BASE_SHA / PR_HEAD_SHA are not commit SHAs');
        process.exit(2);
      }
      files = changedFiles(PR_BASE_SHA, PR_HEAD_SHA);
      const b = await readBody();
      if (!b) {
        console.error('UNKNOWN: could not read the pull request body');
        process.exit(2);
      }
      body = b.body;
      console.log(`body read from the ${b.source}`);
    }
  } catch (err) {
    console.error(`UNKNOWN: ${err.message}`);
    process.exit(2);
  }
  const r = evaluate({ files, body, codeowners: readFileSync(codeownersPath, 'utf8') });
  if (r.verdict === 'unknown') {
    console.error(`UNKNOWN: ${r.why}`);
    process.exit(2);
  }
  for (const h of r.hits || []) console.log(`sensitive: ${h.file}  (CODEOWNERS ${h.pattern})`);
  if (r.verdict === 'fail') {
    console.error(
      `::error::sensitive-paths-reviewed: ${r.why}.\n` +
        'This pull request touches the sensitive paths listed above. Add to its body:\n\n' +
        '## Security review:\n' +
        'What you checked: who can call the changed code, what it can move or expose, which grants,\n' +
        'policies or guards apply, and which test proves the refusal.\n\n' +
        'Then re-run this job (editing the body is enough; it re-reads it).'
    );
    process.exit(1);
  }
  console.log(`sensitive-paths-reviewed: ${r.why} (${(r.hits || []).length} sensitive file(s))`);
}
