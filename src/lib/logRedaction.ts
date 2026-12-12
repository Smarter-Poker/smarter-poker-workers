/**
 * Secret and credential redaction for worker logs and persisted error columns
 * (Wave 3 security hardening, 2026-12-12).
 *
 * Ensures unhandled errors, HTTP/SDK client errors (OpenAI, Twilio, Resend,
 * PostgREST, fetch), and `cron_execution_log.error` rows never leak bearer
 * tokens, JWTs, Supabase secret keys, third-party API keys, database URLs
 * with credentials, or configured runtime environment secrets.
 */
import { CRITICAL_ENV_KEYS } from './envHygiene.js';

const REDACTED = '[REDACTED]';

const SECRET_ENV_NAME_RE =
  /(?:^|_)(?:SECRET|TOKEN|KEY|PASSWORD|PASS|CREDENTIAL|PRIVATE|DSN|DATABASE_URL)(?:$|\b)/i;

const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  // Authorization header values (Bearer / Basic)
  [/(\bAuthorization\s*[:=]\s*(?:Bearer|Basic)\s+)[^\s'",;)}\]]+/gi, `$1${REDACTED}`],
  [/(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{12,}/g, `$1${REDACTED}`],
  // JWTs (header.payload.signature)
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED],
  // Supabase secret / publishable keys
  [/\bsb_(?:secret|publishable)_[A-Za-z0-9_-]{8,}\b/g, REDACTED],
  // Common provider API key formats
  [/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g, REDACTED],
  [/\bxai-[A-Za-z0-9_-]{12,}\b/g, REDACTED],
  [/\bre_[A-Za-z0-9_-]{12,}\b/g, REDACTED],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{12,}\b/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{12,}\b/g, REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, REDACTED],
  // URL embedded credentials: scheme://user:password@host
  [/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^/\s@]+(@)/gi, `$1${REDACTED}$2`],
  // Sensitive query params or key=value pairs
  [
    /(\b(?:api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|auth[-_]?token|client[-_]?secret|cron[-_]?secret|service[-_]?role[-_]?key|secret|password|passwd)\s*[=:]\s*['"]?)[^&\s'",;)}\]]+/gi,
    `$1${REDACTED}`,
  ],
];

function collectRuntimeSecrets(env: Record<string, string | undefined>): string[] {
  const secrets = new Set<string>();
  const criticalSet = new Set<string>(CRITICAL_ENV_KEYS);
  for (const [name, raw] of Object.entries(env)) {
    if (!raw || typeof raw !== 'string') continue;
    if (name === 'SUPABASE_URL' || name === 'NEXT_PUBLIC_SUPABASE_URL' || name === 'TWILIO_PHONE_NUMBER') {
      continue;
    }
    if (!criticalSet.has(name) && !SECRET_ENV_NAME_RE.test(name)) continue;
    const trimmed = raw.trim();
    // Skip very short placeholder values to avoid mangling normal words.
    if (trimmed.length >= 10) {
      secrets.add(trimmed);
    }
  }
  return Array.from(secrets).sort((a, b) => b.length - a.length);
}

/**
 * Redact known secret patterns and configured runtime secret values from a string.
 */
export function redactSecrets(
  input: string,
  env: Record<string, string | undefined> = process.env,
): string {
  if (!input) return input;
  let out = input;

  for (const secret of collectRuntimeSecrets(env)) {
    if (out.includes(secret)) {
      out = out.split(secret).join(REDACTED);
    }
  }

  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }

  return out;
}

/**
 * Produce a compact, single-line, secret-redacted description of an unknown
 * thrown error. Deliberately avoids serializing raw HTTP client request/config
 * bags (which frequently embed Authorization headers or API keys).
 */
export function formatSafeError(
  err: unknown,
  env: Record<string, string | undefined> = process.env,
  maxLength = 1000,
): string {
  let raw: string;
  if (err instanceof Error) {
    const extras: string[] = [];
    const rec = err as unknown as Record<string, unknown>;
    if (typeof rec.code === 'string' || typeof rec.code === 'number') {
      extras.push(`code=${String(rec.code)}`);
    }
    if (typeof rec.status === 'number') {
      extras.push(`status=${rec.status}`);
    }
    const suffix = extras.length > 0 ? ` (${extras.join(', ')})` : '';
    raw = `${err.name || 'Error'}: ${err.message}${suffix}`;
  } else if (typeof err === 'string') {
    raw = err;
  } else if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    const msg = typeof rec.message === 'string' ? rec.message : undefined;
    const code = typeof rec.code === 'string' || typeof rec.code === 'number' ? String(rec.code) : undefined;
    if (msg) {
      raw = code ? `${msg} (code=${code})` : msg;
    } else {
      raw = '[non-Error object thrown]';
    }
  } else {
    raw = String(err);
  }

  const sanitized = redactSecrets(raw, env).replace(/[\r\n]+/g, ' ').trim();
  if (sanitized.length <= maxLength) return sanitized;
  return `${sanitized.slice(0, maxLength - 3)}...`;
}

/**
 * Mask a phone number for debug logs while preserving the last 4 digits for correlation.
 */
export function maskPhoneNumber(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length <= 4) return '***';
  return `***-${digits.slice(-4)}`;
}
