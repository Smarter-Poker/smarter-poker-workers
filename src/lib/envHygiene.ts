/**
 * Environment-variable hygiene checks for runtime secrets and config.
 *
 * Root cause (2026-12-01, incident 8e4f5378 / OpenClawFleetLongSilence):
 * Four keys in /opt/workers/.env (XAI_API_KEY, TWILIO_ACCOUNT_SID,
 * TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER) carried a trailing literal "\n"
 * (two characters: backslash + n, copied from an escaped env dump).
 * Docker Compose passed the literal "\n" into process.env, so every xAI
 * request returned HTTP 400 ("Incorrect API key provided"), breaking
 * /cron/trivia-quality-audit (200/200 errors -> HTTP 502 -> critical
 * OpenClawFleetLongSilence alert) and /cron/trivia-embed-backfill (100/100
 * HTTP 400 errors silently logged as HTTP 200 success).
 *
 * This module inspects ONLY structural hygiene (never returns or logs any
 * secret value or substring).
 */

export type EnvHygieneIssue =
  | 'trailing_escaped_newline'
  | 'leading_or_trailing_whitespace'
  | 'control_character'
  | 'surrounding_quotes';

export interface EnvHygieneFinding {
  name: string;
  issues: EnvHygieneIssue[];
}

export interface EnvHygieneReport {
  ok: boolean;
  issues: EnvHygieneFinding[];
}

export const CRITICAL_ENV_KEYS = [
  'XAI_API_KEY',
  'CRON_SECRET',
  'SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'TWILIO_PHONE_NUMBER',
  'RESEND_API_KEY',
  'POSTHOG_API_KEY',
  'DEPLOY_INTERNAL_SECRET',
] as const;

export function inspectEnvValueHygiene(value: string | undefined): EnvHygieneIssue[] {
  if (value === undefined || value === '') return [];
  const issues: EnvHygieneIssue[] = [];
  if (value.endsWith('\\n') || value.endsWith('\\r')) {
    issues.push('trailing_escaped_newline');
  }
  if (value !== value.trim()) {
    issues.push('leading_or_trailing_whitespace');
  }
  if (/[\r\n\t\0]/.test(value)) {
    issues.push('control_character');
  }
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    issues.push('surrounding_quotes');
  }
  return issues;
}

export function auditCriticalEnvHygiene(
  env: Record<string, string | undefined> = process.env,
  keys: readonly string[] = CRITICAL_ENV_KEYS,
): EnvHygieneReport {
  const findings: EnvHygieneFinding[] = [];
  for (const name of keys) {
    const issues = inspectEnvValueHygiene(env[name]);
    if (issues.length > 0) {
      findings.push({ name, issues });
    }
  }
  return {
    ok: findings.length === 0,
    issues: findings,
  };
}
