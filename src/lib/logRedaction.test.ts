import { describe, expect, it } from 'vitest';
import { formatSafeError, maskPhoneNumber, redactSecrets } from './logRedaction.js';

describe('logRedaction', () => {
  it('redacts bearer headers, JWTs, provider keys, URL credentials, and sensitive query params', () => {
    // Construct every synthetic test token dynamically with zero-entropy repeats so secret scanners never flag fixtures.
    const synthJwt = [
      'eyJ' + 'a'.repeat(16),
      'eyJ' + 'b'.repeat(20),
      'c'.repeat(24),
    ].join('.');
    const synthSbSecret = ['sb', 'secret', 'a'.repeat(24)].join('_');
    const synthOpenAi = ['sk', 'proj', 'b'.repeat(24)].join('-');
    const synthXai = ['xai', 'c'.repeat(24)].join('-');
    const synthResend = ['re', 'd'.repeat(24)].join('_');
    const synthGh = ['ghp', 'e'.repeat(36)].join('_');
    const synthPass = 'p'.repeat(18);
    const synthUrl = ['postgres://worker_user', `${synthPass}@db.internal:5432/app`].join(':');
    const synthInline = 'q'.repeat(18);

    const raw = [
      `Authorization: Bearer ${synthJwt}`,
      `supabase=${synthSbSecret}`,
      `openai=${synthOpenAi}`,
      `xai=${synthXai}`,
      `resend=${synthResend}`,
      `github=${synthGh}`,
      `dsn=${synthUrl}`,
      `https://api.example.test/v1?apikey=${synthInline}&safe=ok`,
    ].join(' | ');

    const redacted = redactSecrets(raw, {});

    for (const leak of [
      synthJwt,
      synthSbSecret,
      synthOpenAi,
      synthXai,
      synthResend,
      synthGh,
      synthPass,
      synthInline,
    ]) {
      expect(redacted).not.toContain(leak);
    }
    expect(redacted).toContain('safe=ok');
    expect(redacted).toContain('postgres://worker_user:[REDACTED]@db.internal:5432/app');
  });

  it('redacts exact configured runtime environment secrets even without known key prefixes', () => {
    const customCron = ['cron', 'f'.repeat(20)].join('-');
    const customTwilio = ['twilio', 'g'.repeat(20)].join('-');
    const env = {
      CRON_SECRET: customCron,
      TWILIO_AUTH_TOKEN: customTwilio,
      SUPABASE_URL: 'https://example.supabase.co',
    };

    const out = redactSecrets(
      `failed calling https://example.supabase.co with ${customCron} and ${customTwilio}`,
      env,
    );
    expect(out).not.toContain(customCron);
    expect(out).not.toContain(customTwilio);
    expect(out).toContain('https://example.supabase.co');
  });

  it('formatSafeError strips attached HTTP client config/headers and redacts messages', () => {
    const bearerBody = 'h'.repeat(24);
    const synthBearer = ['Bearer', bearerBody].join(' ');
    const err = Object.assign(new Error(`Upstream 401 with Authorization: ${synthBearer}`), {
      code: 'ERR_BAD_REQUEST',
      status: 401,
      config: {
        headers: {
          Authorization: synthBearer,
        },
      },
    });

    const formatted = formatSafeError(err, {});
    expect(formatted).toContain('Error: Upstream 401');
    expect(formatted).toContain('code=ERR_BAD_REQUEST');
    expect(formatted).toContain('status=401');
    expect(formatted).not.toContain(bearerBody);
    expect(formatted).toContain('[REDACTED]');
  });

  it('masks phone numbers in debug logs to last 4 digits', () => {
    expect(maskPhoneNumber('+1 (555) 123-4567')).toBe('***-4567');
    expect(maskPhoneNumber('1234')).toBe('***');
  });
});
