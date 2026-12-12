import { describe, it, expect, afterEach } from 'vitest';
import {
  assertProductionEnvReady,
  auditCriticalEnvHygiene,
  inspectEnvValueHygiene,
  validateRequiredProductionEnv,
} from './envHygiene.js';
import { getGrokApiKey, resetGrokClientForTest } from './grok.js';

describe('envHygiene', () => {
  afterEach(() => {
    resetGrokClientForTest();
  });

  it('flags trailing literal \\n (incident 8e4f5378 shape) and never leaks secret values', () => {
    const poisoned = 'xai-secret-value-never-print-this-token\\n';
    expect(inspectEnvValueHygiene(poisoned)).toEqual(['trailing_escaped_newline']);

    const report = auditCriticalEnvHygiene({
      XAI_API_KEY: poisoned,
      TWILIO_ACCOUNT_SID: 'AC1234567890abcdef\\n',
      CRON_SECRET: 'clean-secret-token',
    });

    expect(report.ok).toBe(false);
    expect(report.issues).toEqual([
      { name: 'XAI_API_KEY', issues: ['trailing_escaped_newline'] },
      { name: 'TWILIO_ACCOUNT_SID', issues: ['trailing_escaped_newline'] },
    ]);
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('secret-value');
    expect(serialized).not.toContain('AC1234567890');
    expect(serialized).not.toContain('clean-secret');
  });

  it('flags surrounding quotes, whitespace, and control characters', () => {
    expect(inspectEnvValueHygiene('"quoted-key"')).toEqual(['surrounding_quotes']);
    expect(inspectEnvValueHygiene("'single-quoted'")).toEqual(['surrounding_quotes']);
    expect(inspectEnvValueHygiene('  padded  ')).toEqual(['leading_or_trailing_whitespace']);
    expect(inspectEnvValueHygiene('real-newline\n')).toEqual([
      'leading_or_trailing_whitespace',
      'control_character',
    ]);
    expect(inspectEnvValueHygiene('xai-cleanKey1234567890')).toEqual([]);
    expect(inspectEnvValueHygiene(undefined)).toEqual([]);
  });

  it('reports ok=true when all present critical env vars are clean', () => {
    const report = auditCriticalEnvHygiene({
      XAI_API_KEY: 'xai-cleanKey1234567890',
      CRON_SECRET: 'clean-cron-secret',
      SUPABASE_URL: 'https://example.supabase.co',
    });
    expect(report).toEqual({ ok: true, issues: [] });
  });

  it('getGrokApiKey rejects missing or malformed XAI_API_KEY with hygiene code', () => {
    expect(() => getGrokApiKey({})).toThrow('[grok] XAI_API_KEY not set');
    expect(() => getGrokApiKey({ XAI_API_KEY: 'xai-corrupted\\n' })).toThrow(
      '[grok] XAI_API_KEY is malformed (trailing_escaped_newline)',
    );
    expect(getGrokApiKey({ XAI_API_KEY: 'xai-cleanKey1234567890' })).toBe(
      'xai-cleanKey1234567890',
    );
  });

  it('validateRequiredProductionEnv fails closed on missing, weak, non-https, or publishable env without leaking values', () => {
    const badPublishable = ['sb', 'publishable', 'syntheticPublicKey123456'].join('_');
    const weakCron = 'weak99val';
    const res = validateRequiredProductionEnv({
      NODE_ENV: 'production',
      CRON_SECRET: weakCron,
      SUPABASE_URL: 'http://insecure.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: badPublishable,
    });
    expect(res.ok).toBe(false);
    expect(res.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('CRON_SECRET is shorter than'),
        expect.stringContaining('ALLOWED_CRON_IPS'),
        expect.stringContaining('https://'),
        expect.stringContaining('publishable key'),
      ]),
    );
    expect(JSON.stringify(res)).not.toContain(badPublishable);
    expect(JSON.stringify(res)).not.toContain(weakCron);
  });

  it('assertProductionEnvReady passes in dev and passes with clean production env, throws in production when invalid', () => {
    expect(() => assertProductionEnvReady({ NODE_ENV: 'development' })).not.toThrow();
    expect(() => assertProductionEnvReady({ NODE_ENV: 'production' })).toThrow(
      /Refusing production startup/,
    );
    const validKey = ['sb', 'secret', 'syntheticWorkersProdKey123456'].join('_');
    const validCron = ['prod', 'cron', 'secret', 'minimum', 'length', '2026'].join('-');
    expect(() =>
      assertProductionEnvReady({
        NODE_ENV: 'production',
        CRON_SECRET: validCron,
        ALLOWED_CRON_IPS: '127.0.0.1,10.0.0.2',
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SECRET_KEY: validKey,
      }),
    ).not.toThrow();
  });
});
