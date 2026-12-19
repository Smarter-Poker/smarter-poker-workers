/**
 * GET/POST /cron/anti-cheat-triage-digest
 *
 * Bounded, non-spamming daily operator triage summary for public.anti_cheat_flags.
 *
 * Why this exists (2026-12-19):
 *   112 open anti_cheat_flags accumulated back to October 26 without an
 *   operator alert summary separating newly opened high/critical flags from
 *   the historical open backlog.
 *
 * Behavior:
 *   1. Queries public.anti_cheat_flags with getSupabaseWithTimeout + withDeadline:
 *      (a) newly opened high and critical flags in the trailing 24h window,
 *          grouped by flag_type and severity, plus top 10 player/counterparty
 *          summaries with whitelisted parsed reason metrics (zero raw secrets
 *          or IP addresses);
 *      (b) total status = 'open' backlog counts (total_open, open_over_7d,
 *          oldest_open_at, breakdown by flag_type and severity).
 *   2. `?dry_run=1` (or `?preview=1`) returns the full JSON digest receipt and
 *      rendered plain-text summary without calling Resend.
 *   3. Quiet 24h windows (0 new high/critical flags and not `?force=1`) return
 *      200 OK with `sent: 0, skipped: 'quiet_window'` and send zero email spam.
 *   4. When >= 1 new high/critical flag opened in the trailing 24h (or `force=1`),
 *      sends one concise plain-text email via Resend with AbortSignal.timeout
 *      and full key/address redaction on failures.
 *
 * Exports `fetchAntiCheatTriageSummary` and `renderAntiCheatTriageSection` so
 * any combined daily operator digest can embed the exact section directly.
 *
 * Auth: /cron/* middleware chain.
 */
import type { Context } from 'hono';
import { getSupabaseWithTimeout } from '../lib/supabase.js';
import { withDeadline } from '../lib/withDeadline.js';
import { redactSecrets } from '../lib/logRedaction.js';

export const WINDOW_HOURS = 24;
export const OVERDUE_DAYS = 7;
export const DEADLINE_MS = 45_000;
export const QUERY_TIMEOUT_MS = 15_000;
export const RESEND_TIMEOUT_MS = 20_000;
export const RESEND_URL = 'https://api.resend.com/emails';
export const DEFAULT_FROM_EMAIL = 'alerts@smarter.poker';
export const MAX_NEW_FLAGS_ROWS = 500;
export const MAX_OPEN_BACKLOG_ROWS = 2_000;
export const TOP_SUMMARIES_LIMIT = 10;

export const OUTPUT_EMOJI_RE = /\p{Extended_Pictographic}/u;
export const OUTPUT_DASHES_RE = /[\u2013\u2014]/;

export const DRY_RUN_NOTE =
  'Dry run sends nothing: no Resend call and no database mutation.';

export type TriageRecipientSource =
  | 'ANTI_CHEAT_DIGEST_EMAIL'
  | 'OPS_ALERT_EMAIL'
  | 'FLEET_DIGEST_EMAIL'
  | 'unset';

export type TriageSkipReason =
  | 'quiet_window'
  | 'recipient_unset'
  | 'resend_key_unset'
  | 'deadline';

export interface TriageTopFlagSummary {
  flag_id: string;
  player_id: string;
  counterparty_id: string | null;
  flag_type: string;
  severity: 'critical' | 'high';
  flagged_at: string;
  detector: string | null;
  metrics: Record<string, number | string>;
}

export interface NewHighCriticalSummary {
  total: number;
  truncated: boolean;
  by_severity: { critical: number; high: number };
  by_flag_type: Record<string, number>;
  top_flags: TriageTopFlagSummary[];
}

export interface OpenBacklogSummary {
  total_open: number;
  open_over_7d: number;
  oldest_open_at: string | null;
  sampled_rows: number;
  truncated: boolean;
  by_flag_type: Record<string, number>;
  by_severity: Record<string, number>;
}

export interface AntiCheatTriageSummary {
  window: {
    hours: number;
    since: string;
    until: string;
  };
  new_flags: NewHighCriticalSummary;
  backlog: OpenBacklogSummary;
}

export interface AntiCheatTriageDigestResult {
  ok: boolean;
  dry_run: boolean;
  force: boolean;
  should_send: boolean;
  sent: 0 | 1;
  recipients: number;
  recipient_source: TriageRecipientSource;
  resend_id?: string;
  skipped?: TriageSkipReason;
  window: AntiCheatTriageSummary['window'];
  new_flags: NewHighCriticalSummary;
  backlog: OpenBacklogSummary;
  subject: string;
  text?: string;
  notes: string[];
  duration_ms: number;
  timestamp: string;
}

interface RawFlagRow {
  id?: unknown;
  player_id?: unknown;
  flag_type?: unknown;
  severity?: unknown;
  reason?: unknown;
  status?: unknown;
  flagged_at?: unknown;
}

const WHITELISTED_NUMERIC_REASON_KEYS = [
  'hands_together',
  'giver_loss_ratio',
  'net_chips_transferred',
  'net_big_blinds_transferred',
  'giver_win_rate_excluding_pair',
  'shared_devices',
  'shared_ips',
  'shared_hands',
  'actions_sampled',
  'sample_count',
  'mean_delta_ms',
  'std_delta_ms',
] as const;

function plainText(input: string): string {
  return redactSecrets(input)
    .replace(new RegExp(OUTPUT_DASHES_RE.source, 'g'), '-')
    .replace(new RegExp(OUTPUT_EMOJI_RE.source, 'gu'), '')
    .trim();
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * Extracts only safe, non-secret scalar metrics and counterparty identifiers
 * from anti_cheat_flags.reason JSON. Raw IP lists and arbitrary text fields are
 * never copied into emails or logs.
 */
export function parseReasonMetrics(rawReason: unknown): {
  detector: string | null;
  counterparty_id: string | null;
  metrics: Record<string, number | string>;
} {
  if (typeof rawReason !== 'string' || rawReason.trim() === '') {
    return { detector: null, counterparty_id: null, metrics: {} };
  }
  let parsed: Record<string, unknown>;
  try {
    const obj: unknown = JSON.parse(rawReason);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      return { detector: null, counterparty_id: null, metrics: {} };
    }
    parsed = obj as Record<string, unknown>;
  } catch {
    return { detector: null, counterparty_id: null, metrics: {} };
  }

  const detectorRaw = nonEmptyString(parsed.detector);
  const detector = detectorRaw ? plainText(detectorRaw).slice(0, 64) : null;

  let counterpartyId = nonEmptyString(parsed.counterparty_user_id);
  if (!counterpartyId && Array.isArray(parsed.other_user_ids)) {
    counterpartyId = nonEmptyString(parsed.other_user_ids[0]);
  }
  if (counterpartyId) {
    counterpartyId = plainText(counterpartyId).slice(0, 64);
  }

  const metrics: Record<string, number | string> = {};
  const role = nonEmptyString(parsed.role);
  if (role && (role === 'giver' || role === 'receiver')) {
    metrics.role = role;
  }

  for (const key of WHITELISTED_NUMERIC_REASON_KEYS) {
    const num = finiteNumber(parsed[key]);
    if (num !== null) {
      metrics[key] = Number.isInteger(num) ? num : Number(num.toFixed(3));
    }
  }

  if (Array.isArray(parsed.evidence)) {
    const safeEvidence = parsed.evidence
      .filter((item): item is string => typeof item === 'string')
      .map((item) => plainText(item).replace(/[^a-zA-Z0-9_:-]/g, ''))
      .filter((item) => item.length > 0 && item.length <= 40)
      .slice(0, 5);
    if (safeEvidence.length > 0) {
      metrics.evidence = safeEvidence.join('+');
    }
  }

  return { detector, counterparty_id: counterpartyId, metrics };
}

export function parseRecipients(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
}

export function resolveTriageRecipients(
  env: Record<string, string | undefined>,
): { recipients: string[]; source: TriageRecipientSource } {
  const dedicated = parseRecipients(env.ANTI_CHEAT_DIGEST_EMAIL);
  if (dedicated.length > 0) {
    return { recipients: dedicated, source: 'ANTI_CHEAT_DIGEST_EMAIL' };
  }
  const ops = parseRecipients(env.OPS_ALERT_EMAIL);
  if (ops.length > 0) {
    return { recipients: ops, source: 'OPS_ALERT_EMAIL' };
  }
  const fleet = parseRecipients(env.FLEET_DIGEST_EMAIL);
  if (fleet.length > 0) {
    return { recipients: fleet, source: 'FLEET_DIGEST_EMAIL' };
  }
  return { recipients: [], source: 'unset' };
}

function shortId(id: string | null): string {
  if (!id) return '-';
  const cleaned = plainText(id);
  return cleaned.length <= 12 ? cleaned : `${cleaned.slice(0, 8)}..${cleaned.slice(-4)}`;
}

function formatUtcStamp(iso: string | null): string {
  if (!iso) return 'none';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return plainText(iso);
  const s = new Date(ms).toISOString();
  return `${s.slice(0, 10)} ${s.slice(11, 16)} UTC`;
}

function formatCountsMap(counts: Record<string, number>): string {
  const entries = Object.entries(counts).sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  if (entries.length === 0) return 'none';
  return entries.map(([k, v]) => `${plainText(k)}=${v}`).join(', ');
}

/**
 * Pure plain-text section renderer (no emojis, no en/em dashes, zero secrets).
 * Reusable inside any combined daily operator digest as well as standalone mail.
 */
export function renderAntiCheatTriageSection(summary: AntiCheatTriageSummary): {
  subject: string;
  text: string;
} {
  const dayLabel = summary.window.until.slice(0, 10);
  const { new_flags: recent, backlog } = summary;
  const subject =
    recent.total > 0
      ? `Smarter.Poker anti-cheat triage: ${recent.total} new high/critical (${recent.by_severity.critical} critical, ${backlog.total_open} open total) - ${dayLabel}`
      : `Smarter.Poker anti-cheat triage: 0 new high/critical (${backlog.total_open} open backlog) - ${dayLabel}`;

  const lines: string[] = [
    'Smarter.Poker anti-cheat operator triage digest',
    `Window: ${formatUtcStamp(summary.window.since)} to ${formatUtcStamp(summary.window.until)} (${summary.window.hours}h)`,
    '',
    'Newly opened high and critical flags (trailing 24h)',
    `  Total new high/critical: ${recent.total}${recent.truncated ? ` (capped at ${MAX_NEW_FLAGS_ROWS})` : ''}`,
    `  By severity: critical=${recent.by_severity.critical}, high=${recent.by_severity.high}`,
    `  By flag_type: ${formatCountsMap(recent.by_flag_type)}`,
  ];

  if (recent.top_flags.length > 0) {
    lines.push('', `Top ${recent.top_flags.length} newly opened high/critical flags`);
    for (const item of recent.top_flags) {
      const metricPairs = Object.entries(item.metrics)
        .map(([k, v]) => `${k}=${v}`)
        .join(', ');
      const peerPart = item.counterparty_id ? ` vs ${shortId(item.counterparty_id)}` : '';
      const detectorPart = item.detector ? ` [${item.detector}]` : '';
      const metricsPart = metricPairs ? ` (${metricPairs})` : '';
      lines.push(
        `  - [${item.severity.toUpperCase()}] ${plainText(item.flag_type)} player=${shortId(item.player_id)}${peerPart} at ${formatUtcStamp(item.flagged_at)}${detectorPart}${metricsPart}`,
      );
    }
  }

  lines.push(
    '',
    'Open review backlog (all severities, status=open)',
    `  Total open: ${backlog.total_open}${backlog.truncated ? ` (sampled oldest ${backlog.sampled_rows})` : ''}`,
    `  Open over ${OVERDUE_DAYS}d: ${backlog.open_over_7d}`,
    `  Oldest open flag: ${formatUtcStamp(backlog.oldest_open_at)}`,
    `  Open by flag_type: ${formatCountsMap(backlog.by_flag_type)}`,
    `  Open by severity: ${formatCountsMap(backlog.by_severity)}`,
  );

  return {
    subject: plainText(subject),
    text: `${lines.map((line) => plainText(line)).join('\n').replace(/\n{3,}/g, '\n\n')}\n`,
  };
}

export interface FetchTriageOptions {
  now?: Date;
  deadlineAt?: number;
  windowHours?: number;
}

export async function fetchAntiCheatTriageSummary(
  options: FetchTriageOptions = {},
): Promise<AntiCheatTriageSummary> {
  const now = options.now ?? new Date();
  const windowHours = options.windowHours ?? WINDOW_HOURS;
  const untilIso = now.toISOString();
  const sinceIso = new Date(now.getTime() - windowHours * 3_600_000).toISOString();
  const overdueCutoffMs = now.getTime() - OVERDUE_DAYS * 86_400_000;
  const deadlineAt = options.deadlineAt ?? Date.now() + DEADLINE_MS;

  const client = getSupabaseWithTimeout(QUERY_TIMEOUT_MS);

  const remainingForRecent = Math.max(1_000, Math.min(QUERY_TIMEOUT_MS, deadlineAt - Date.now()));
  const {
    data: recentData,
    count: recentCount,
    error: recentErr,
  } = await withDeadline(
    client
      .from('anti_cheat_flags')
      .select('id, player_id, flag_type, severity, reason, status, flagged_at', { count: 'exact' })
      .eq('status', 'open')
      .in('severity', ['high', 'critical'])
      .gte('flagged_at', sinceIso)
      .lt('flagged_at', untilIso)
      .order('flagged_at', { ascending: false })
      .limit(MAX_NEW_FLAGS_ROWS),
    remainingForRecent,
    'anti_cheat_flags recent high/critical read',
  );

  if (recentErr) {
    throw new Error(`anti_cheat_flags recent query failed: ${redactSecrets(recentErr.message)}`);
  }
  if (!Array.isArray(recentData)) {
    throw new Error('anti_cheat_flags recent query returned malformed payload');
  }

  const remainingForBacklog = Math.max(1_000, Math.min(QUERY_TIMEOUT_MS, deadlineAt - Date.now()));
  const {
    data: backlogData,
    count: backlogCount,
    error: backlogErr,
  } = await withDeadline(
    client
      .from('anti_cheat_flags')
      .select('id, flag_type, severity, flagged_at', { count: 'exact' })
      .eq('status', 'open')
      .order('flagged_at', { ascending: true })
      .limit(MAX_OPEN_BACKLOG_ROWS),
    remainingForBacklog,
    'anti_cheat_flags open backlog read',
  );

  if (backlogErr) {
    throw new Error(`anti_cheat_flags backlog query failed: ${redactSecrets(backlogErr.message)}`);
  }
  if (!Array.isArray(backlogData)) {
    throw new Error('anti_cheat_flags backlog query returned malformed payload');
  }

  const recentRows = recentData as RawFlagRow[];
  const byRecentSeverity = { critical: 0, high: 0 };
  const byRecentType: Record<string, number> = {};
  const normalizedRecent: TriageTopFlagSummary[] = [];

  for (const row of recentRows) {
    const sev = row.severity === 'critical' ? 'critical' : row.severity === 'high' ? 'high' : null;
    if (!sev) continue;
    const flagType = plainText(nonEmptyString(row.flag_type) ?? 'unknown');
    const flagId = nonEmptyString(row.id) ?? 'unknown';
    const playerId = nonEmptyString(row.player_id) ?? 'unknown';
    const flaggedAt = nonEmptyString(row.flagged_at) ?? untilIso;

    byRecentSeverity[sev] += 1;
    byRecentType[flagType] = (byRecentType[flagType] ?? 0) + 1;

    const parsedReason = parseReasonMetrics(row.reason);
    normalizedRecent.push({
      flag_id: flagId,
      player_id: playerId,
      counterparty_id: parsedReason.counterparty_id,
      flag_type: flagType,
      severity: sev,
      flagged_at: flaggedAt,
      detector: parsedReason.detector,
      metrics: parsedReason.metrics,
    });
  }

  normalizedRecent.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'critical' ? -1 : 1;
    return b.flagged_at.localeCompare(a.flagged_at);
  });

  const totalRecent =
    typeof recentCount === 'number'
      ? Math.max(recentCount, normalizedRecent.length)
      : normalizedRecent.length;

  const backlogRows = backlogData as RawFlagRow[];
  const backlogByType: Record<string, number> = {};
  const backlogBySeverity: Record<string, number> = {};
  let openOver7d = 0;
  let oldestOpenAt: string | null = null;

  for (const row of backlogRows) {
    const flagType = plainText(nonEmptyString(row.flag_type) ?? 'unknown');
    const severity = plainText(nonEmptyString(row.severity) ?? 'unknown');
    backlogByType[flagType] = (backlogByType[flagType] ?? 0) + 1;
    backlogBySeverity[severity] = (backlogBySeverity[severity] ?? 0) + 1;

    const flaggedAt = nonEmptyString(row.flagged_at);
    if (flaggedAt) {
      if (oldestOpenAt === null || flaggedAt < oldestOpenAt) {
        oldestOpenAt = flaggedAt;
      }
      const ts = Date.parse(flaggedAt);
      if (!Number.isNaN(ts) && ts <= overdueCutoffMs) {
        openOver7d += 1;
      }
    }
  }

  const totalOpen =
    typeof backlogCount === 'number'
      ? Math.max(backlogCount, backlogRows.length)
      : backlogRows.length;

  return {
    window: {
      hours: windowHours,
      since: sinceIso,
      until: untilIso,
    },
    new_flags: {
      total: totalRecent,
      truncated: totalRecent > normalizedRecent.length,
      by_severity: byRecentSeverity,
      by_flag_type: byRecentType,
      top_flags: normalizedRecent.slice(0, TOP_SUMMARIES_LIMIT),
    },
    backlog: {
      total_open: totalOpen,
      open_over_7d: openOver7d,
      oldest_open_at: oldestOpenAt,
      sampled_rows: backlogRows.length,
      truncated: totalOpen > backlogRows.length,
      by_flag_type: backlogByType,
      by_severity: backlogBySeverity,
    },
  };
}

function describeResendFailure(error: unknown, secrets: string[]): string {
  const name = error instanceof Error ? error.name : 'Error';
  const msg = error instanceof Error ? error.message : String(error);
  const causeObj =
    error && typeof error === 'object' && 'cause' in error
      ? (error as { cause?: unknown }).cause
      : null;
  const code =
    causeObj && typeof causeObj === 'object' && 'code' in causeObj && typeof (causeObj as { code?: unknown }).code === 'string'
      ? (causeObj as { code: string }).code
      : null;
  let detail = `${name}: ${msg}${code ? ` (${code})` : ''}`;
  for (const secret of secrets) {
    if (secret) detail = detail.split(secret).join('[redacted]');
  }
  return redactSecrets(detail);
}

async function sendTriageEmail(mail: {
  key: string;
  from: string;
  to: string[];
  subject: string;
  text: string;
}): Promise<{ id?: string }> {
  let response: Response;
  try {
    response = await fetch(RESEND_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${mail.key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: mail.from,
        to: mail.to,
        subject: mail.subject,
        text: mail.text,
      }),
      signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(
      `resend request failed before a response: ${describeResendFailure(err, [mail.key, ...mail.to])}`,
    );
  }
  if (!response.ok) {
    throw new Error(`resend HTTP ${response.status}`);
  }
  const body: unknown = await response.json().catch(() => null);
  const id =
    body && typeof body === 'object' && !Array.isArray(body)
      ? nonEmptyString((body as Record<string, unknown>).id)
      : null;
  return id ? { id } : {};
}

export interface RunTriageDigestOptions {
  dryRun: boolean;
  force: boolean;
  now?: Date;
  clock?: () => number;
  deadlineMs?: number;
}

export async function runAntiCheatTriageDigest(
  options: RunTriageDigestOptions,
): Promise<AntiCheatTriageDigestResult> {
  const clock = options.clock ?? Date.now;
  const startedAt = clock();
  const deadlineMs = options.deadlineMs ?? DEADLINE_MS;
  const deadlineAt = startedAt + deadlineMs;
  const now = options.now ?? new Date();

  const { recipients, source: recipientSource } = resolveTriageRecipients(process.env);
  const key = (process.env.RESEND_API_KEY ?? '').trim();
  const from = (process.env.RESEND_FROM_EMAIL ?? '').trim() || DEFAULT_FROM_EMAIL;

  const summary = await fetchAntiCheatTriageSummary({
    now,
    deadlineAt,
    windowHours: WINDOW_HOURS,
  });

  const { subject, text } = renderAntiCheatTriageSection(summary);
  const shouldSend = summary.new_flags.total > 0 || options.force;

  const result: AntiCheatTriageDigestResult = {
    ok: true,
    dry_run: options.dryRun,
    force: options.force,
    should_send: shouldSend,
    sent: 0,
    recipients: recipients.length,
    recipient_source: recipientSource,
    window: summary.window,
    new_flags: summary.new_flags,
    backlog: summary.backlog,
    subject,
    notes: [],
    duration_ms: 0,
    timestamp: '',
  };

  const finish = (skipped?: TriageSkipReason, markError = false): AntiCheatTriageDigestResult => {
    if (skipped) result.skipped = skipped;
    if (markError) result.ok = false;
    result.duration_ms = clock() - startedAt;
    result.timestamp = new Date().toISOString();
    return result;
  };

  if (options.dryRun) {
    result.text = text;
    result.notes.push(DRY_RUN_NOTE);
    return finish();
  }

  if (!shouldSend) {
    result.notes.push(
      'No newly opened high or critical anti_cheat_flags in trailing 24h; skipping operator email.',
    );
    return finish('quiet_window', false);
  }

  if (recipients.length === 0) {
    result.notes.push(
      'ANTI_CHEAT_DIGEST_EMAIL, OPS_ALERT_EMAIL, and FLEET_DIGEST_EMAIL are unset; digest could not be sent.',
    );
    return finish('recipient_unset', true);
  }

  if (!key) {
    result.notes.push('RESEND_API_KEY is unset; digest could not be sent.');
    return finish('resend_key_unset', true);
  }

  if (clock() - startedAt > deadlineMs) {
    result.notes.push(`Triage queries exceeded ${deadlineMs}ms budget; email skipped.`);
    return finish('deadline', true);
  }

  const sent = await sendTriageEmail({
    key,
    from,
    to: recipients,
    subject,
    text,
  });
  result.sent = 1;
  if (sent.id) result.resend_id = sent.id;
  return finish();
}

export async function antiCheatTriageDigest(c: Context) {
  const dryRun = c.req.query('dry_run') === '1' || c.req.query('preview') === '1';
  const force = c.req.query('force') === '1';
  try {
    const result = await runAntiCheatTriageDigest({ dryRun, force });
    return c.json(result, result.ok ? 200 : 503);
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const safeError = redactSecrets(raw);
    console.warn('[anti-cheat-triage-digest] failed:', safeError);
    return c.json({ ok: false, error: safeError }, 500);
  }
}
