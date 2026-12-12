/**
 * Twilio wrapper — SMS only. Lazy-init client, same env vars as World Hub:
 *   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER
 *
 * Ported from World Hub's src/lib/commander/twilio.js but trimmed to just
 * the two exports cron handlers need (sendSMS + isTwilioConfigured).
 * The dozen+ seat/tournament/home-game helpers are app-domain code that
 * doesn't belong in a workers repo.
 */
import twilio from 'twilio';
import { inspectEnvValueHygiene } from './envHygiene.js';
import { formatSafeError, maskPhoneNumber } from './logRedaction.js';
import { getSupabase } from './supabase.js';

type TwilioClient = ReturnType<typeof twilio>;

let cached: TwilioClient | null = null;

export interface TwilioConfig {
  accountSid: string;
  authToken: string;
  phoneNumber: string;
}

export function getTwilioConfig(
  env: Record<string, string | undefined> = process.env,
): { config: TwilioConfig | null; reason?: string } {
  const sid = env.TWILIO_ACCOUNT_SID;
  const token = env.TWILIO_AUTH_TOKEN;
  const from = env.TWILIO_PHONE_NUMBER;
  if (!sid || !token || !from) {
    return { config: null, reason: 'Twilio not configured' };
  }
  const malformed: string[] = [];
  for (const [name, value] of [
    ['TWILIO_ACCOUNT_SID', sid],
    ['TWILIO_AUTH_TOKEN', token],
    ['TWILIO_PHONE_NUMBER', from],
  ] as const) {
    const issues = inspectEnvValueHygiene(value);
    if (issues.length > 0) malformed.push(`${name}:${issues.join('+')}`);
  }
  if (malformed.length > 0) {
    return { config: null, reason: `Twilio config malformed (${malformed.join(', ')})` };
  }
  return { config: { accountSid: sid, authToken: token, phoneNumber: from } };
}

function getClient(): { client: TwilioClient | null; from: string | null; reason?: string } {
  const { config, reason } = getTwilioConfig();
  if (!config) {
    cached = null;
    return { client: null, from: null, reason };
  }
  if (!cached) {
    cached = twilio(config.accountSid, config.authToken);
  }
  return { client: cached, from: config.phoneNumber };
}

export function resetTwilioClientForTest(): void {
  cached = null;
}

export function isTwilioConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return getTwilioConfig(env).config !== null;
}

/** Minimal E.164 normalizer. Keeps leading + if present, strips everything else. */
function formatPhoneNumber(phone: string): string | null {
  if (!phone) return null;
  const trimmed = phone.trim();
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return null;
  if (hasPlus) return '+' + digits;
  // Assume US if 10 digits, otherwise let Twilio reject
  if (digits.length === 10) return '+1' + digits;
  if (digits.length === 11 && digits.startsWith('1')) return '+' + digits;
  return '+' + digits;
}

export interface SmsResult {
  success: boolean;
  suppressed?: boolean;
  messageId?: string;
  status?: string;
  reason?: string;
}

export interface SendSmsOptions {
  suppressionCheck?: (phone: string) => Promise<boolean>;
  statusCallback?: string;
}

export function smsStatusCallbackUrl(
  env: Record<string, string | undefined> = process.env,
): string {
  const explicit = (env.TWILIO_STATUS_CALLBACK_URL ?? '').trim();
  if (explicit) return explicit;
  const base = (env.DIGEST_PUBLIC_BASE_URL ?? '').trim() || 'https://smarter.poker';
  return `${base.replace(/\/+$/, '')}/api/webhooks/twilio-status`;
}

export async function isSmsNumberSuppressed(phone: string): Promise<boolean> {
  try {
    if (!(process.env.SUPABASE_SERVICE_ROLE_KEY ?? '').trim()) return false;
    const supabase = getSupabase();
    const { data, error } = await supabase.rpc('fn_sms_number_is_suppressed', { p_phone: phone });
    return !error && data === true;
  } catch {
    return false;
  }
}

export async function sendSMS(
  to: string,
  body: string,
  options: SendSmsOptions = {},
): Promise<SmsResult> {
  const { client, from, reason } = getClient();
  if (!client || !from) {
    console.debug('[SMS MOCK]', maskPhoneNumber(to), `len=${body.length}`);
    return { success: false, reason: reason ?? 'Twilio not configured' };
  }

  const formatted = formatPhoneNumber(to);
  if (!formatted) return { success: false, reason: 'Invalid phone number' };

  const checkSuppressed = options.suppressionCheck ?? isSmsNumberSuppressed;
  if (await checkSuppressed(formatted)) {
    return {
      success: false,
      suppressed: true,
      reason: 'number refused by the carrier (suppressed)',
    };
  }

  try {
    const statusCallback = options.statusCallback ?? smsStatusCallbackUrl();
    const message = await client.messages.create({
      body,
      from,
      to: formatted,
      statusCallback,
    });
    return { success: true, messageId: message.sid, status: message.status };
  } catch (err) {
    const msg = formatSafeError(err);
    console.warn('[twilio] SMS send error:', msg);
    return { success: false, reason: msg };
  }
}
