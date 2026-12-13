import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const envSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
export const isSupabaseEnabled =
  process.env.NEXT_PUBLIC_ENABLE_SUPABASE === 'true' &&
  Boolean(envSupabaseUrl);

const supabaseUrl = envSupabaseUrl || 'https://localhost.placeholder';
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 'placeholder-anon-key';

const fastFetch: typeof fetch = (url, options = {}) => {
  return fetch(url, {
    ...options,
    signal: options.signal || AbortSignal.timeout(5000),
  });
};

// Public / client-safe anon Supabase client.
// Server-side writes MUST use getServiceSupabase() from '@/lib/supabase-admin'.
export const supabase: SupabaseClient | null = isSupabaseEnabled
  ? createClient(supabaseUrl, supabaseAnonKey, { global: { fetch: fastFetch } })
  : null;
