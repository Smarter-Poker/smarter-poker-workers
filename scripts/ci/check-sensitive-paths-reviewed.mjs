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
// INDEPENDENT REVIEW (2026-12-11, second step). For the money, sign-in, roles,
// workflow and guardrail entries (and migrations whose change touches those)
// the body section is not enough: a different agent session must also record
// "Independent security review: ACCEPT <head sha> - session <id>" in a pull
// request comment, on the exact current head. Rules, modes and the emergency
// path: scripts/ci/independent-security-review.mjs.
//
// Exit codes (CLAUDE.md 10.86): 0 pass or not applicable, 1 review missing,
// 2 could not tell (no CODEOWNERS, no diff, no body).
//
// In CI (pull_request): the base and head SHAs, the number and the event's copy
// of the body are read from the event file the runner writes (GITHUB_EVENT_PATH),
// not from workflow expressions: a required job may not read
// github.event.pull_request.* in an expression, because it is empty on a
// merge_group event.
// PR_BASE_SHA, PR_HEAD_SHA, PR_NUMBER and PR_BODY override the file when set.
// GITHUB_REPOSITORY and GITHUB_TOKEN re-read the live body, so editing the body
// and re-running the job is enough; the event's copy is used if that fails.
// Locally / in tests: --files <file with one path per line> --body <file>
// [--evidence <json {head, comments, messages, contents}>].
// Any event other than pull_request passes: the pull request already ran it.

import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseRegisterModes,
  filesNeedingIndependentReview,
  authorSessions,
  evaluateIndependentReview,
  fetchPullRequestEvidence,
} from './independent-security-review.mjs';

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

/** The pull request as the runner recorded it for this event, or {} when there is none. */
export function pullRequestFromEvent(env = process.env) {
  try {
    const pr = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')).pull_request;
    return pr && typeof pr === 'object' ? pr : {};
  } catch {
    return {};
  }
}

/** What the check needs to know about the pull request: explicit env first, then the event file. */
export function pullRequestContext(env = process.env) {
  const pr = pullRequestFromEvent(env);
  const pick = (fromEnv, fromEvent) => (fromEnv !== undefined && fromEnv !== '' ? fromEnv : fromEvent);
  return {
    base: pick(env.PR_BASE_SHA, pr.base?.sha),
    head: pick(env.PR_HEAD_SHA, pr.head?.sha),
    number: pick(env.PR_NUMBER, pr.number === undefined ? undefined : String(pr.number)),
    // An empty body is a real answer (no review written), so only "absent" falls through.
    body: env.PR_BODY !== undefined ? env.PR_BODY : pr.body === null ? '' : pr.body,
  };
}

async function readBody({ number: PR_NUMBER, body: PR_BODY }) {
  const { GITHUB_TOKEN, GITHUB_REPOSITORY } = process.env;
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

/** The text a pull request adds to one file (its "+" lines), or null when git cannot say. */
function addedText(base, head, file) {
  try {
    const out = execFileSync('git', ['diff', '--no-renames', '-U0', `${base}...${head}`, '--', file], {
      encoding: 'utf8',
      maxBuffer: 1 << 28,
    });
    const added = out
      .split('\n')
      .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
      .map((l) => l.slice(1));
    // A pure deletion adds nothing; deleting a sensitive migration still needs the review.
    return added.length ? added.join('\n') : null;
  } catch {
    return null;
  }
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
      const ctx = pullRequestContext();
      const { base: PR_BASE_SHA, head: PR_HEAD_SHA } = ctx;
      if (!/^[0-9a-f]{40}$/.test(PR_BASE_SHA || '') || !/^[0-9a-f]{40}$/.test(PR_HEAD_SHA || '')) {
        console.error('UNKNOWN: the pull request base / head are not commit SHAs (PR_BASE_SHA, PR_HEAD_SHA or the event file)');
        process.exit(2);
      }
      files = changedFiles(PR_BASE_SHA, PR_HEAD_SHA);
      const b = await readBody(ctx);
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
  const codeowners = readFileSync(codeownersPath, 'utf8');
  const r = evaluate({ files, body, codeowners });
  if (r.verdict === 'unknown') {
    console.error(`UNKNOWN: ${r.why}`);
    process.exit(2);
  }
  for (const h of r.hits || []) console.log(`sensitive: ${h.file}  (CODEOWNERS ${h.pattern})`);

  // Second step: an independent review for the money / sign-in / roles entries.
  const register = parseRegisterModes(codeowners, patternToRegExp);
  const touched = (r.hits || []).map((h) => h.file);
  let ir = null;
  let needing = [];
  try {
    if (local) {
      const ev = opt('--evidence') ? JSON.parse(readFileSync(opt('--evidence'), 'utf8')) : {};
      const contents = ev.contents || {};
      needing = filesNeedingIndependentReview(touched, register, (f) =>
        Object.prototype.hasOwnProperty.call(contents, f) ? contents[f] : null
      );
      if (needing.length) {
        ir = evaluateIndependentReview({ headSha: ev.head, sessions: authorSessions(ev.messages), comments: ev.comments });
      }
    } else {
      const ctx = pullRequestContext();
      needing = filesNeedingIndependentReview(touched, register, (f) => addedText(ctx.base, ctx.head, f));
      if (needing.length) {
        const { GITHUB_TOKEN, GITHUB_REPOSITORY } = process.env;
        if (!GITHUB_REPOSITORY || !/^\d+$/.test(ctx.number || '')) {
          console.error('UNKNOWN: an independent review is needed but GITHUB_REPOSITORY / the pull request number are missing');
          process.exit(2);
        }
        const evidence = await fetchPullRequestEvidence({ repository: GITHUB_REPOSITORY, number: ctx.number, token: GITHUB_TOKEN });
        ir = evaluateIndependentReview({
          headSha: ctx.head,
          sessions: authorSessions(evidence.messages),
          comments: evidence.comments,
        });
      }
    }
  } catch (err) {
    console.error(`UNKNOWN: could not read the independent review evidence (${err.message})`);
    process.exit(2);
  }
  for (const n of needing) console.log(`independent review needed: ${n.file}  (${n.why})`);
  for (const n of ir?.notes || []) console.log(`note: ${n}`);
  if (ir?.emergency) {
    const e = ir.emergency;
    const record = `EMERGENCY SECURITY REVIEW OVERRIDE used by ${e.who} at ${e.at} on head ${e.sha}: ${e.reason} (${e.url})`;
    console.log(`::warning::${record}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      try {
        writeFileSync(
          process.env.GITHUB_STEP_SUMMARY,
          `### Emergency security review override\n\n${record}\n\nAn independent review is still owed on this pull request after the outage.\n`,
          { flag: 'a' }
        );
      } catch {
        /* the log line above is the record */
      }
    }
  }

  const failures = [];
  if (r.verdict === 'fail') failures.push('body');
  if (ir && ir.verdict === 'fail') failures.push('independent');
  if (failures.includes('body')) {
    console.error(
      `::error::sensitive-paths-reviewed: ${r.why}.\n` +
        'This pull request touches the sensitive paths listed above. Add to its body:\n\n' +
        '## Security review:\n' +
        'What you checked: who can call the changed code, what it can move or expose, which grants,\n' +
        'policies or guards apply, and which test proves the refusal.\n\n' +
        'Then re-run this job (editing the body is enough; it re-reads it).'
    );
  }
  if (failures.includes('independent')) {
    console.error(
      `::error::sensitive-paths-reviewed: ${ir.why}.\n` +
        'The files marked "independent review needed" above need a review by a DIFFERENT agent session\n' +
        'than the one that wrote these commits. That session posts a pull request comment:\n\n' +
        '  Independent security review: ACCEPT <current head SHA> - session <its session id>\n\n' +
        'Every push needs a fresh review of the new head. Then re-run this job.\n' +
        'Active outage only: "Emergency security review override: <head SHA> - <reason>" (recorded).\n' +
        'Rules: scripts/ci/independent-security-review.mjs.'
    );
  }
  if (failures.length) process.exit(1);
  console.log(
    `sensitive-paths-reviewed: ${r.why} (${(r.hits || []).length} sensitive file(s))` +
      (ir ? `; ${ir.why} (${needing.length} file(s) needing independent review)` : '')
  );
}
