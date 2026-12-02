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
  messageId?: string;
  status?: string;
  reason?: string;
}

export async function sendSMS(to: string, body: string): Promise<SmsResult> {
  const { client, from, reason } = getClient();
  if (!client || !from) {
    console.debug('[SMS MOCK]', to, body);
    return { success: false, reason: reason ?? 'Twilio not configured' };
  }

  const formatted = formatPhoneNumber(to);
  if (!formatted) return { success: false, reason: 'Invalid phone number' };

  try {
    const message = await client.messages.create({ body, from, to: formatted });
    return { success: true, messageId: message.sid, status: message.status };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[twilio] SMS send error:', msg);
    return { success: false, reason: msg };
  }
}
