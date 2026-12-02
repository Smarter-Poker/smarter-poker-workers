import { describe, it, expect, afterEach } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getOptionalGrokApiKey, resetGrokClientForTest } from './grok.js';
import {
  getTwilioConfig,
  isTwilioConfigured,
  resetTwilioClientForTest,
  sendSMS,
} from './twilio.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..', '..');
const SRC_ROOT = join(REPO_ROOT, 'src');

function walkNonTestTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...walkNonTestTsFiles(full));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) {
      results.push(full);
    }
  }
  return results;
}

describe('env hygiene source-contract law (incident 8e4f5378)', () => {
  const savedEnv = {
    TWILIO_ACCOUNT_SID: process.env.TWILIO_ACCOUNT_SID,
    TWILIO_AUTH_TOKEN: process.env.TWILIO_AUTH_TOKEN,
    TWILIO_PHONE_NUMBER: process.env.TWILIO_PHONE_NUMBER,
  };

  afterEach(() => {
    resetGrokClientForTest();
    resetTwilioClientForTest();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('forbids raw process.env reads of XAI_API_KEY or TWILIO_* outside validated lib modules', () => {
    const allowedOwners = new Set([
      'src/lib/grok.ts',
      'src/lib/twilio.ts',
      'src/lib/envHygiene.ts',
    ]);
    const rawReadPattern =
      /process\.env(?:\.(?:XAI_API_KEY|TWILIO_ACCOUNT_SID|TWILIO_AUTH_TOKEN|TWILIO_PHONE_NUMBER)\b|\[['"](?:XAI_API_KEY|TWILIO_ACCOUNT_SID|TWILIO_AUTH_TOKEN|TWILIO_PHONE_NUMBER)['"]\])/;

    const violations: string[] = [];
    for (const file of walkNonTestTsFiles(SRC_ROOT)) {
      const rel = relative(REPO_ROOT, file).replace(/\\/g, '/');
      if (allowedOwners.has(rel)) continue;
      const text = readFileSync(file, 'utf8');
      const lines = text.split('\n');
      lines.forEach((line, idx) => {
        if (rawReadPattern.test(line)) {
          violations.push(`${rel}:${idx + 1}: ${line.trim()}`);
        }
      });
    }

    expect(violations).toEqual([]);
  });

  it('keeps /health envHygiene and auto-deploy-workers deploy gate wired', () => {
    const healthSrc = readFileSync(join(SRC_ROOT, 'routes', 'health.ts'), 'utf8');
    const workflowSrc = readFileSync(
      join(REPO_ROOT, '.github', 'workflows', 'auto-deploy-workers.yml'),
      'utf8',
    );
    expect(healthSrc).toContain('auditCriticalEnvHygiene');
    expect(healthSrc).toContain('envHygiene');
    expect(workflowSrc).toContain('"envHygiene":{"ok":true');
  });

  it('getOptionalGrokApiKey returns undefined when unset, returns clean keys, and throws on malformed keys', () => {
    expect(getOptionalGrokApiKey({})).toBeUndefined();
    expect(getOptionalGrokApiKey({ XAI_API_KEY: '' })).toBeUndefined();
    expect(getOptionalGrokApiKey({ XAI_API_KEY: 'xai-cleanKey123' })).toBe('xai-cleanKey123');
    expect(() => getOptionalGrokApiKey({ XAI_API_KEY: 'xai-badKey\\n' })).toThrow(
      '[grok] XAI_API_KEY is malformed (trailing_escaped_newline)',
    );
  });

  it('getTwilioConfig and isTwilioConfigured reject poisoned TWILIO_* values without leaking secrets', () => {
    const cleanEnv = {
      TWILIO_ACCOUNT_SID: 'test-twilio-account-sid-clean',
      TWILIO_AUTH_TOKEN: 'secret-auth-token-do-not-leak',
      TWILIO_PHONE_NUMBER: '+15551234567',
    };
    expect(isTwilioConfigured(cleanEnv)).toBe(true);
    expect(getTwilioConfig(cleanEnv)).toEqual({
      config: {
        accountSid: cleanEnv.TWILIO_ACCOUNT_SID,
        authToken: cleanEnv.TWILIO_AUTH_TOKEN,
        phoneNumber: cleanEnv.TWILIO_PHONE_NUMBER,
      },
    });

    const poisonedEnv = {
      TWILIO_ACCOUNT_SID: 'test-twilio-account-sid-poisoned\\n',
      TWILIO_AUTH_TOKEN: 'secret-auth-token-do-not-leak\\n',
      TWILIO_PHONE_NUMBER: '+15551234567\\n',
    };
    expect(isTwilioConfigured(poisonedEnv)).toBe(false);
    const res = getTwilioConfig(poisonedEnv);
    expect(res.config).toBeNull();
    expect(res.reason).toContain('TWILIO_ACCOUNT_SID:trailing_escaped_newline');
    expect(res.reason).toContain('TWILIO_AUTH_TOKEN:trailing_escaped_newline');
    expect(res.reason).toContain('TWILIO_PHONE_NUMBER:trailing_escaped_newline');
    expect(res.reason).not.toContain('test-twilio-account-sid');
    expect(res.reason).not.toContain('secret-auth-token');
    expect(res.reason).not.toContain('5551234567');
  });

  it('sendSMS returns malformed hygiene reason instead of calling Twilio with poisoned env', async () => {
    process.env.TWILIO_ACCOUNT_SID = 'test-twilio-account-sid-poisoned\\n';
    process.env.TWILIO_AUTH_TOKEN = 'secret-auth-token-do-not-leak';
    process.env.TWILIO_PHONE_NUMBER = '"+15551234567"';
    resetTwilioClientForTest();

    const result = await sendSMS('+15559876543', 'test body');
    expect(result.success).toBe(false);
    expect(result.reason).toContain('TWILIO_ACCOUNT_SID:trailing_escaped_newline');
    expect(result.reason).toContain('TWILIO_PHONE_NUMBER:surrounding_quotes');
    expect(result.reason).not.toContain('secret-auth-token');
  });
});
