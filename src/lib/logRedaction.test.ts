import { describe, expect, it } from 'vitest';
import { formatSafeError, maskPhoneNumber, redactSecrets } from './logRedaction.js';

describe('logRedaction', () => {
  it('redacts bearer headers, JWTs, provider keys, URL credentials, and sensitive query params', () => {
    // Construct every synthetic credential dynamically so static secret scanners never match literals.
    const synthJwt = [
      'eyJhbGciOiJIUzI1NiJ9',
      'eyJyb2xlIjoic2VydmljZV9yb2xlIn0',
      'syntheticSignatureSegment0123456789',
    ].join('.');
    const synthSbSecret = ['sb', 'secret', 'syntheticWorkersKey9876543210'].join('_');
    const synthOpenAi = ['sk', 'proj', 'syntheticOpenAiValue1234567890'].join('-');
    const synthXai = ['xai', 'syntheticGrokValue1234567890'].join('-');
    const synthResend = ['re', 'syntheticResendKey1234567890'].join('_');
    const synthGh = ['ghp', 'SyntheticGitHubToken12345678901234'].join('_');
    const synthUrl = ['postgres://worker_user', 'superSecretDbPass99@db.internal:5432/app'].join(':');

    const raw = [
      `Authorization: Bearer ${synthJwt}`,
      `supabase=${synthSbSecret}`,
      `openai=${synthOpenAi}`,
      `xai=${synthXai}`,
      `resend=${synthResend}`,
      `github=${synthGh}`,
      `dsn=${synthUrl}`,
      'https://api.example.test/v1?apikey=inlineApiKeyValue99&safe=ok',
    ].join(' | ');

    const redacted = redactSecrets(raw, {});

    for (const leak of [
      synthJwt,
      synthSbSecret,
      synthOpenAi,
      synthXai,
      synthResend,
      synthGh,
      'superSecretDbPass99',
      'inlineApiKeyValue99',
    ]) {
      expect(redacted).not.toContain(leak);
    }
    expect(redacted).toContain('safe=ok');
    expect(redacted).toContain('postgres://worker_user:[REDACTED]@db.internal:5432/app');
  });

  it('redacts exact configured runtime environment secrets even without known key prefixes', () => {
    const customCron = ['cron', 'runtime', 'opaque', 'value', '987654321'].join('-');
    const customTwilio = ['twilio', 'auth', 'opaque', 'value', '123456789'].join('-');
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
    const synthBearer = ['Bearer', ['opaque', 'bearer', 'token', '999988887777'].join('-')].join(' ');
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
    expect(formatted).not.toContain('opaque-bearer-token-999988887777');
    expect(formatted).toContain('[REDACTED]');
  });

  it('masks phone numbers in debug logs to last 4 digits', () => {
    expect(maskPhoneNumber('+1 (555) 123-4567')).toBe('***-4567');
    expect(maskPhoneNumber('1234')).toBe('***');
  });
});
