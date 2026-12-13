import 'server-only';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { getServerEnv } from './env';

const serviceFetch: typeof fetch = (url, options = {}) => {
  return fetch(url, {
    ...options,
    signal: options.signal || AbortSignal.timeout(4000),
  });
};

let warnedMissingServiceKey = false;

/**
 * Server-only Supabase admin client (service_role).
 * Compile-time blocked from client bundles via `import 'server-only'`.
 * Returns null when Supabase is disabled, OFFLINE_MODE is true, or SUPABASE_SERVICE_ROLE_KEY is missing.
 */
export function getServiceSupabase(): SupabaseClient | null {
  const env = getServerEnv();
  if (env.OFFLINE_MODE || !env.NEXT_PUBLIC_ENABLE_SUPABASE) {
    return null;
  }

  const supabaseUrl = env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    if (!warnedMissingServiceKey && env.NEXT_PUBLIC_ENABLE_SUPABASE) {
      warnedMissingServiceKey = true;
      console.error('[supabase-admin] SUPABASE_SERVICE_ROLE_KEY is not set; cloud writes disabled.');
    }
    return null;
  }

  return createClient(supabaseUrl, serviceKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
    global: { fetch: serviceFetch },
  });
}
