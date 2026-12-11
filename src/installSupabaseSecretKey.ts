/**
 * Side-effect module: imported FIRST by src/index.ts so that every later
 * module-load read of SUPABASE_SERVICE_ROLE_KEY sees this app's own named
 * secret key when one is configured (lib/supabaseSecretKey.ts).
 */
import { installSupabaseSecretKey } from './lib/supabaseSecretKey.js';

installSupabaseSecretKey(process.env);
