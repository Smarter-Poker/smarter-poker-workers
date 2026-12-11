/**
 * Security lane X1 (2026-12-11): the workers service prefers its own named Supabase
 * secret key (SUPABASE_SECRET_KEY, sb_secret_) over the shared legacy
 * service_role key, installed before any module reads it.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { installSupabaseSecretKey, resolveSupabaseSecretKey, isSupabaseSecretKey } from "./supabaseSecretKey.js";

const SECRET = 'sb_secret_unitTestOnly_0123456789abcdef';
const LEGACY = 'eyJunit.legacy.jwt';
const quiet = { error: () => {} };

describe('engine Supabase secret key', () => {
  it('prefers the app key and installs it under the legacy name', () => {
    const env: Record<string, string | undefined> = { SUPABASE_SECRET_KEY: ` ${SECRET} `, SUPABASE_SERVICE_ROLE_KEY: LEGACY };
    expect(resolveSupabaseSecretKey(env)).toEqual({ key: SECRET, source: 'secret' });
    expect(installSupabaseSecretKey(env, quiet)).toBe('secret');
    expect(env.SUPABASE_SERVICE_ROLE_KEY).toBe(SECRET);
  });

  it('falls back to the legacy key and refuses a publishable or malformed app key without printing it', () => {
    expect(installSupabaseSecretKey({ SUPABASE_SERVICE_ROLE_KEY: LEGACY }, quiet)).toBe('legacy');
    for (const bad of ['sb_publishable_abcdefghijklmnopqrstuvwxyz', 'sb_secret_short', 'garbage']) {
      const env: Record<string, string | undefined> = { SUPABASE_SECRET_KEY: bad, SUPABASE_SERVICE_ROLE_KEY: LEGACY };
      const errors: string[] = [];
      expect(installSupabaseSecretKey(env, { error: (m) => errors.push(m) })).toBe('legacy');
      expect(env.SUPABASE_SERVICE_ROLE_KEY).toBe(LEGACY);
      expect(errors).toHaveLength(1);
      expect(errors[0]).not.toContain(bad);
      expect(isSupabaseSecretKey(bad)).toBe(false);
    }
    expect(installSupabaseSecretKey({}, quiet)).toBe('none');
  });

  it('the service installs it as its first import, and the central client resolves it', () => {
    const src = readFileSync(resolve(__dirname, '..', 'index.ts'), 'utf8');
    const firstImport = src.split('\n').find((line) => line.startsWith('import '));
    expect(firstImport).toBe("import './installSupabaseSecretKey.js';");
    const client = readFileSync(resolve(__dirname, 'supabase.ts'), 'utf8');
    expect(client).toContain('resolveSupabaseSecretKey(process.env).key');
  });
});
