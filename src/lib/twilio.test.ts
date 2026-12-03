import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  resetTwilioClientForTest,
  sendSMS,
  smsStatusCallbackUrl,
} from './twilio.js';

describe('workers twilio SMS suppression and statusCallback contract', () => {
  const saved = {
    TWILIO_ACCOUNT_SID: process.env.TWILIO_ACCOUNT_SID,
    TWILIO_AUTH_TOKEN: process.env.TWILIO_AUTH_TOKEN,
    TWILIO_PHONE_NUMBER: process.env.TWILIO_PHONE_NUMBER,
    TWILIO_STATUS_CALLBACK_URL: process.env.TWILIO_STATUS_CALLBACK_URL,
    DIGEST_PUBLIC_BASE_URL: process.env.DIGEST_PUBLIC_BASE_URL,
  };

  afterEach(() => {
    resetTwilioClientForTest();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    vi.restoreAllMocks();
  });

  it('derives the Twilio delivery receipt callback URL from env or canonical base', () => {
    expect(smsStatusCallbackUrl({})).toBe('https://smarter.poker/api/webhooks/twilio-status');
    expect(smsStatusCallbackUrl({ DIGEST_PUBLIC_BASE_URL: 'https://staging.smarter.poker/' })).toBe(
      'https://staging.smarter.poker/api/webhooks/twilio-status',
    );
    expect(
      smsStatusCallbackUrl({ TWILIO_STATUS_CALLBACK_URL: 'https://custom.example/cb' }),
    ).toBe('https://custom.example/cb');
  });

  it('refuses a carrier-suppressed number before calling Twilio', async () => {
    process.env.TWILIO_ACCOUNT_SID = `AC${'0'.repeat(32)}`;
    process.env.TWILIO_AUTH_TOKEN = 'test-auth-token';
    process.env.TWILIO_PHONE_NUMBER = '+18885550000';
    resetTwilioClientForTest();

    const result = await sendSMS('555-867-5309', 'hello', {
      suppressionCheck: async (phone) => {
        expect(phone).toBe('+15558675309');
        return true;
      },
    });
    expect(result).toEqual({
      success: false,
      suppressed: true,
      reason: 'number refused by the carrier (suppressed)',
    });
  });

  it('wires fn_sms_number_is_suppressed and statusCallback on messages.create in source', () => {
    const src = readFileSync(resolve(__dirname, './twilio.ts'), 'utf8');
    expect(src).toContain("rpc('fn_sms_number_is_suppressed'");
    expect(src).toMatch(/client\.messages\.create\(\{[\s\S]*?statusCallback/);
  });
});
