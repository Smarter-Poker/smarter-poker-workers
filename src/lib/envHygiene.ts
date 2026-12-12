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

import { resolveSupabaseSecretKey } from './supabaseSecretKey.js';

export const CRITICAL_ENV_KEYS = [
  'XAI_API_KEY',
  'OPENAI_API_KEY',
  'CRON_SECRET',
  'SUPABASE_URL',
  'SUPABASE_SECRET_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'TWILIO_PHONE_NUMBER',
  'RESEND_API_KEY',
  'ONESIGNAL_REST_API_KEY',
  'POSTHOG_API_KEY',
  'DEPLOY_INTERNAL_SECRET',
] as const;

export const MIN_PRODUCTION_CRON_SECRET_LENGTH = 16;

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

export interface ProductionEnvValidation {
  ok: boolean;
  errors: string[];
}

/**
 * Fail-closed startup validation for production worker processes.
 * Returns only env var names and structural issue codes — never any values.
 */
export function validateRequiredProductionEnv(
  env: Record<string, string | undefined> = process.env,
): ProductionEnvValidation {
  const errors: string[] = [];

  const cronSecret = env.CRON_SECRET;
  if (!cronSecret) {
    errors.push('CRON_SECRET is missing');
  } else {
    const cronIssues = inspectEnvValueHygiene(cronSecret);
    if (cronIssues.length > 0) {
      errors.push(`CRON_SECRET is malformed (${cronIssues.join(',')})`);
    } else if (cronSecret.length < MIN_PRODUCTION_CRON_SECRET_LENGTH) {
      errors.push(`CRON_SECRET is shorter than ${MIN_PRODUCTION_CRON_SECRET_LENGTH} characters`);
    }
  }

  const allowedIps = (env.ALLOWED_CRON_IPS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (allowedIps.length === 0) {
    errors.push('ALLOWED_CRON_IPS is missing or empty');
  }

  const supaUrl = env.NEXT_PUBLIC_SUPABASE_URL ?? env.SUPABASE_URL;
  if (!supaUrl) {
    errors.push('SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL) is missing');
  } else {
    const urlIssues = inspectEnvValueHygiene(supaUrl);
    if (urlIssues.length > 0) {
      errors.push(`SUPABASE_URL is malformed (${urlIssues.join(',')})`);
    } else if (!supaUrl.startsWith('https://')) {
      errors.push('SUPABASE_URL must use https:// in production');
    }
  }

  const resolvedKey = resolveSupabaseSecretKey(env);
  if (!resolvedKey.key) {
    errors.push('SUPABASE_SECRET_KEY or SUPABASE_SERVICE_ROLE_KEY is missing');
  } else if (resolvedKey.key.startsWith('sb_publishable_')) {
    errors.push('Supabase server key must not be a publishable key');
  } else {
    const rawKey =
      resolvedKey.source === 'secret' ? env.SUPABASE_SECRET_KEY : env.SUPABASE_SERVICE_ROLE_KEY;
    const keyIssues = inspectEnvValueHygiene(rawKey);
    if (keyIssues.length > 0) {
      errors.push(`Supabase server key is malformed (${keyIssues.join(',')})`);
    }
  }

  const hygiene = auditCriticalEnvHygiene(env);
  for (const finding of hygiene.issues) {
    const summary = `${finding.name} is malformed (${finding.issues.join(',')})`;
    if (!errors.includes(summary)) {
      errors.push(summary);
    }
  }

  return { ok: errors.length === 0, errors };
}

export function assertProductionEnvReady(
  env: Record<string, string | undefined> = process.env,
): void {
  if (env.NODE_ENV !== 'production') return;
  const result = validateRequiredProductionEnv(env);
  if (!result.ok) {
    throw new Error(`[env] Refusing production startup: ${result.errors.join('; ')}`);
  }
}
