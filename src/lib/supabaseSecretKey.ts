/**
 * ONE PLACE THE WORKERS SERVICE SUPABASE SERVER KEY COMES FROM (2026-12-11, security lane X1)
 *
 * Supabase issues named secret API keys (sb_secret_...) alongside the legacy
 * service_role JWT. The workers service prefers its own named key, SUPABASE_SECRET_KEY,
 * and falls back to the shared legacy SUPABASE_SERVICE_ROLE_KEY, so the owner
 * can mint one key per app, set it here, and later disable the shared key
 * without touching the other apps.
 *
 * Several worker files read process.env.SUPABASE_SERVICE_ROLE_KEY, many
 * at module load, so src/installSupabaseSecretKey.ts installs the preferred
 * key under that name as the FIRST import of the service entry point (src/index.ts); the central
 * client (src/lib/supabase.ts) also resolves it directly.
 *
 * Only a value shaped like an sb_secret_ key is accepted; a publishable key or
 * anything else is refused (logged without the value) and the legacy key stays
 * in use. supabase-js sends the key on the apikey header, where Supabase
 * accepts secret keys. A secret key is not a JWT: never decode it.
 */
const SECRET_KEY_RE = /^sb_secret_[A-Za-z0-9_-]{16,}$/;

type Env = Record<string, string | undefined>;
export type SecretKeySource = 'secret' | 'legacy' | 'none';

const clean = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export function isSupabaseSecretKey(value: unknown): boolean {
  return SECRET_KEY_RE.test(clean(value));
}

export function resolveSupabaseSecretKey(env: Env = process.env): {
  key: string;
  source: SecretKeySource;
  refused?: string;
} {
  const preferred = clean(env.SUPABASE_SECRET_KEY);
  const legacy = clean(env.SUPABASE_SERVICE_ROLE_KEY);
  if (preferred && isSupabaseSecretKey(preferred)) return { key: preferred, source: 'secret' };
  const refused = preferred
    ? preferred.startsWith('sb_publishable_')
      ? 'publishable key in SUPABASE_SECRET_KEY'
      : 'SUPABASE_SECRET_KEY is not an sb_secret_ key'
    : undefined;
  if (legacy) return { key: legacy, source: 'legacy', ...(refused ? { refused } : {}) };
  return { key: '', source: 'none', ...(refused ? { refused } : {}) };
}

export function installSupabaseSecretKey(
  env: Env = process.env,
  log: { error: (message: string) => void } = console
): SecretKeySource {
  const resolved = resolveSupabaseSecretKey(env);
  if (resolved.refused) log.error(`[supabaseSecretKey] ${resolved.refused}; keeping the legacy service key`);
  if (resolved.source === 'secret') env.SUPABASE_SERVICE_ROLE_KEY = resolved.key;
  return resolved.source;
}
