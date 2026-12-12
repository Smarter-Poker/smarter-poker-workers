// independent-security-review (agent guardrail, 2026-12-11).
//
// The "Security review:" section that check-sensitive-paths-reviewed.mjs asks
// for is written by the same agent session that wrote the change, so it proves
// that someone wrote a review, not that anyone else looked. This module adds
// the second pair of eyes for the paths where one matters most: money,
// sign-in / sessions / the second factor, permissions and roles, the migrations
// that touch any of those, the workflows under .github/ and these guardrails.
//
// WHICH PATHS. .github/CODEOWNERS stays the one register. Comment lines in it
// of the form
//     # independent-review: required    (default from the top of the file)
//     # independent-review: content     (migrations: only when the change itself
//                                         touches money, sign-in or roles)
//     # independent-review: body-only   (the body section is enough)
// set the mode for the entries that follow, until the next such line.
//
// THE REVIEW. A pull request comment, by a repository owner, member or
// collaborator, with one line in this fixed form:
//     Independent security review: ACCEPT <full 40-character head SHA> - session <id>
// (REJECT instead of ACCEPT records a refusal; any dash, en dash, em dash or
// colon separates the SHA from "session"). It counts only when
//   * the SHA is the pull request's CURRENT head: every push makes earlier
//     reviews stale, and the check runs again on every push;
//   * <id> differs from every agent session named in the pull request's own
//     commits (Claude-Session, Agent-Session, Codex-Session or AI-Session
//     trailers; a session URL is reduced to its last path segment). A pull
//     request whose commits name no session cannot show that a review is
//     independent and fails until its author adds an Agent-Session trailer;
//   * no independent review of the same head says REJECT.
//
// EMERGENCY PATH (an active outage only). A comment by an owner, member or
// collaborator:
//     Emergency security review override: <full head SHA> - <what is down and why this cannot wait>
// with at least 20 letters of reason passes the independent-review part for
// that exact head. The check prints and writes to the job summary who used it,
// when, the reason and the comment link; the comment itself stays on the pull
// request as the permanent record. The body "Security review:" section is
// still required, and an independent review is still owed afterwards: post it
// on the merged pull request once the outage is over.

export const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
export const MIN_EMERGENCY_REASON_LETTERS = 20;

const SEP = '\\s*[-\\u2010-\\u2015:]+\\s*';
export const REVIEW_LINE = new RegExp(
  `^[\\s>*_\`]*independent security review[\\s*_]*:[\\s*_]*(ACCEPT|REJECT)\\s+([0-9a-f]{40})${SEP}session\\s+(\\S+)`,
  'i'
);
export const EMERGENCY_LINE = new RegExp(
  `^[\\s>*_\`]*emergency security review override[\\s*_]*:[\\s*_]*([0-9a-f]{40})${SEP}(.+)$`,
  'i'
);
const SESSION_TRAILER = /^\s*(?:claude|agent|codex|ai)-session\s*:\s*(\S+)\s*$/i;

/** A session id or session URL reduced to a comparable id, or null when it is not one. */
export function normalizeSession(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim().replace(/[`*_)\].,;]+$/g, '').replace(/^[`*_(<[]+/g, '');
  s = s.split(/[?#]/)[0];
  if (s.includes('/')) s = s.split('/').filter(Boolean).pop() || '';
  return /^[A-Za-z0-9_-]{6,128}$/.test(s) ? s : null;
}

/** Every agent session named in the trailers of these commit messages. */
export function authorSessions(messages) {
  const out = new Set();
  for (const m of messages || []) {
    for (const line of String(m).split('\n')) {
      const hit = SESSION_TRAILER.exec(line);
      const id = hit && normalizeSession(hit[1]);
      if (id) out.add(id);
    }
  }
  return out;
}

/** CODEOWNERS entries with their independent-review mode. */
export function parseRegisterModes(text, patternToRegExp) {
  const out = [];
  let mode = 'required';
  for (const raw of String(text).split('\n')) {
    const directive = /^\s*#\s*independent-review\s*:\s*(required|content|body-only)\b/i.exec(raw);
    if (directive) {
      mode = directive[1].toLowerCase();
      continue;
    }
    const line = raw.replace(/\s#.*$/, '').trim();
    if (!line || line.startsWith('#')) continue;
    const pattern = line.split(/\s+/)[0];
    if (['*', '**', '/*', '/**'].includes(pattern)) continue;
    out.push({ pattern, mode, re: patternToRegExp(pattern) });
  }
  return out;
}

// What makes a migration a money, sign-in or roles migration. Deliberately
// broad: a false positive costs one review, a false negative is the hole.
export const SENSITIVE_MIGRATION_TEXT = new RegExp(
  [
    // sign-in, sessions, the second factor
    'auth\\.\\w+',
    '\\bmfa\\b',
    'second[_ ]factor',
    '\\btotp\\b',
    'password',
    '\\bsessions?\\b',
    // money
    'wallet',
    'ledger',
    '\\bbalances?\\b',
    '\\bchips?\\b',
    '\\brake',
    'payout',
    'cash_?out',
    'cashier',
    'settle',
    'diamond',
    'purchase',
    'payment',
    'refund',
    'escrow',
    'billing',
    'stripe',
    'promo',
    'bounty',
    'jackpot',
    // permissions and roles
    '\\bgrant\\s',
    '\\brevoke\\s',
    '\\bpolicy\\b',
    'row level security',
    'security\\s+definer',
    'service_role',
    '\\broles?\\b',
    'permission',
    'is_admin',
    '\\badmin',
  ].join('|'),
  'i'
);

/**
 * The touched sensitive files that need an independent review.
 * hits: [{file, pattern}] from the body check; contentOf(file) returns the text
 * the pull request adds to that file, or null when it cannot be read (a deleted
 * file, say), which counts as sensitive.
 */
export function filesNeedingIndependentReview(files, register, contentOf) {
  const out = [];
  for (const file of files) {
    const entry = register.find((x) => x.re.test(file));
    if (!entry || entry.mode === 'body-only') continue;
    if (entry.mode === 'content') {
      const text = contentOf ? contentOf(file) : null;
      if (text != null && !SENSITIVE_MIGRATION_TEXT.test(text)) continue;
      out.push({ file, pattern: entry.pattern, why: text == null ? 'content unreadable' : 'touches money, sign-in or roles' });
      continue;
    }
    out.push({ file, pattern: entry.pattern, why: 'registered path' });
  }
  return out;
}

const letters = (s) => String(s || '').replace(/[^A-Za-z]/g, '').length;

/** Directives found in pull request comments, split into trusted and ignored. */
export function readDirectives(comments) {
  const reviews = [];
  const emergencies = [];
  const ignored = [];
  for (const c of comments || []) {
    const trusted = TRUSTED_ASSOCIATIONS.has(String(c.author_association || '').toUpperCase());
    const who = c.user?.login || 'unknown';
    for (const line of String(c.body || '').replace(/\r/g, '').split('\n')) {
      const r = REVIEW_LINE.exec(line);
      if (r) {
        const d = { kind: 'review', verdict: r[1].toUpperCase(), sha: r[2].toLowerCase(), session: normalizeSession(r[3]), who, at: c.created_at, url: c.html_url };
        (trusted ? reviews : ignored).push(d);
        break;
      }
      const e = EMERGENCY_LINE.exec(line);
      if (e) {
        const d = { kind: 'emergency', sha: e[1].toLowerCase(), reason: e[2].trim(), who, at: c.created_at, url: c.html_url };
        (trusted ? emergencies : ignored).push(d);
        break;
      }
    }
  }
  return { reviews, emergencies, ignored };
}

/**
 * Verdict for the independent-review requirement.
 * { verdict: 'pass'|'fail', why, accepted?, emergency? }
 */
export function evaluateIndependentReview({ headSha, sessions, comments }) {
  const head = String(headSha || '').toLowerCase();
  const authors = sessions instanceof Set ? sessions : new Set(sessions || []);
  const { reviews, emergencies, ignored } = readDirectives(comments);
  const notes = ignored.map((d) => `ignored a ${d.kind} comment by ${d.who}: not an owner, member or collaborator`);

  const emergency = emergencies.find((d) => d.sha === head && letters(d.reason) >= MIN_EMERGENCY_REASON_LETTERS);
  if (emergency) {
    return { verdict: 'pass', why: `EMERGENCY OVERRIDE used by ${emergency.who}`, emergency, notes };
  }
  for (const d of emergencies.filter((x) => x.sha === head)) {
    notes.push(`emergency override by ${d.who} ignored: the reason needs at least ${MIN_EMERGENCY_REASON_LETTERS} letters`);
  }

  const forHead = reviews.filter((d) => d.sha === head);
  if (!forHead.length) {
    const stale = reviews.filter((d) => d.sha !== head);
    if (stale.length) {
      const shas = [...new Set(stale.map((d) => d.sha.slice(0, 12)))].join(', ');
      return { verdict: 'fail', why: `the independent review is stale: it names ${shas}, not the current head ${head.slice(0, 12)} (every push needs a fresh review)`, notes };
    }
    return { verdict: 'fail', why: 'no independent security review comment names the current head', notes };
  }
  if (!authors.size) {
    return {
      verdict: 'fail',
      why: "the pull request's commits name no agent session (Claude-Session or Agent-Session trailer), so no review can be shown to be independent",
      notes,
    };
  }
  const unnamed = forHead.filter((d) => !d.session);
  for (const d of unnamed) notes.push(`review by ${d.who} ignored: its session id is not readable`);
  const same = forHead.filter((d) => d.session && authors.has(d.session));
  for (const d of same) notes.push(`review from session ${d.session} ignored: that session wrote commits in this pull request`);
  const independent = forHead.filter((d) => d.session && !authors.has(d.session));
  if (!independent.length) {
    return { verdict: 'fail', why: 'the only reviews of the current head come from a session that authored this pull request', notes };
  }
  const rejected = independent.filter((d) => d.verdict === 'REJECT');
  if (rejected.length) {
    return { verdict: 'fail', why: `independent review REJECTED the current head (session ${rejected[0].session})`, notes };
  }
  return { verdict: 'pass', why: `independent review ACCEPT from session ${independent[0].session}`, accepted: independent, notes };
}

async function ghPages(url, token, maxPages) {
  const all = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const sep = url.includes('?') ? '&' : '?';
    const res = await fetch(`${url}${sep}per_page=100&page=${page}`, {
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url.replace(/^https:\/\/api\.github\.com/, '')}`);
    const batch = await res.json();
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

/** Pull request comments and commit messages from the GitHub API. */
export async function fetchPullRequestEvidence({ repository, number, token }) {
  const base = `https://api.github.com/repos/${repository}`;
  const comments = await ghPages(`${base}/issues/${number}/comments`, token, 20);
  const commits = await ghPages(`${base}/pulls/${number}/commits`, token, 3);
  return { comments, messages: commits.map((c) => c.commit?.message || '') };
}
