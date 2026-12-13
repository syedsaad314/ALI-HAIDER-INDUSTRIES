// Typed environment validation using Zod 4.
// Fails fast on malformed URLs/enums while allowing dynamic env stubbing in tests and LAN pilot mode.
import { z } from 'zod';

const optionalString = z.preprocess(
  (val) => (typeof val === 'string' && val.trim() === '' ? undefined : val),
  z.string().trim().min(1).optional(),
);

const optionalUrl = z.preprocess(
  (val) => (typeof val === 'string' && val.trim() === '' ? undefined : val),
  z.string().url().optional(),
);

const booleanFlag = (defaultValue = false) =>
  z.preprocess(
    (val) => {
      if (typeof val === 'boolean') return val;
      if (typeof val === 'string') {
        const normalized = val.trim().toLowerCase();
        if (normalized === 'true' || normalized === '1') return true;
        if (normalized === 'false' || normalized === '0' || normalized === '') return false;
      }
      return val;
    },
    z.boolean().default(defaultValue),
  );

export const ClientEnvSchema = z.object({
  NEXT_PUBLIC_ENABLE_SUPABASE: booleanFlag(false),
  NEXT_PUBLIC_SUPABASE_URL: optionalUrl,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: optionalString,
  NEXT_PUBLIC_SITE_URL: optionalUrl,
});

export const ServerEnvSchema = ClientEnvSchema.extend({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  APP_URL: optionalUrl,
  SUPABASE_URL: optionalUrl,
  SUPABASE_SERVICE_ROLE_KEY: optionalString,
  INGEST_API_KEY: optionalString,
  LEGACY_INGEST_KEY: optionalString,
  ADMIN_API_KEY: optionalString,
  OPERATOR_API_KEY: optionalString,
  CRON_SECRET: optionalString,
  DEMO_MODE: booleanFlag(false),
  OFFLINE_MODE: booleanFlag(false),
}).superRefine((env, ctx) => {
  if (env.NEXT_PUBLIC_ENABLE_SUPABASE && !env.NEXT_PUBLIC_SUPABASE_URL && !env.SUPABASE_URL) {
    ctx.addIssue({
      code: 'custom',
      path: ['NEXT_PUBLIC_SUPABASE_URL'],
      message: 'NEXT_PUBLIC_SUPABASE_URL is required when NEXT_PUBLIC_ENABLE_SUPABASE=true',
    });
  }
});

export type ClientEnv = z.infer<typeof ClientEnvSchema>;
export type ServerEnv = z.infer<typeof ServerEnvSchema>;

export function getClientEnv(): ClientEnv {
  const parsed = ClientEnvSchema.safeParse({
    NEXT_PUBLIC_ENABLE_SUPABASE: process.env.NEXT_PUBLIC_ENABLE_SUPABASE,
    NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    NEXT_PUBLIC_SITE_URL: process.env.NEXT_PUBLIC_SITE_URL,
  });
  if (!parsed.success) {
    throw new Error(`[env] Invalid client configuration: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  return parsed.data;
}

export function getServerEnv(): ServerEnv {
  if (typeof window !== 'undefined') {
    throw new Error('[env] getServerEnv() must never be called in the browser.');
  }
  const parsed = ServerEnvSchema.safeParse({
    NEXT_PUBLIC_ENABLE_SUPABASE: process.env.NEXT_PUBLIC_ENABLE_SUPABASE,
    NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    NEXT_PUBLIC_SITE_URL: process.env.NEXT_PUBLIC_SITE_URL,
    NODE_ENV: process.env.NODE_ENV || 'development',
    APP_URL: process.env.APP_URL,
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    INGEST_API_KEY: process.env.INGEST_API_KEY,
    LEGACY_INGEST_KEY: process.env.LEGACY_INGEST_KEY,
    ADMIN_API_KEY: process.env.ADMIN_API_KEY,
    OPERATOR_API_KEY: process.env.OPERATOR_API_KEY,
    CRON_SECRET: process.env.CRON_SECRET,
    DEMO_MODE: process.env.DEMO_MODE,
    OFFLINE_MODE: process.env.OFFLINE_MODE,
  });
  if (!parsed.success) {
    throw new Error(`[env] Invalid server configuration: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  return parsed.data;
}

export function getEffectiveIngestKey(): string | undefined {
  const env = getServerEnv();
  return env.INGEST_API_KEY || env.LEGACY_INGEST_KEY;
}
