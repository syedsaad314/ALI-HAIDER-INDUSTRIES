// Fixed-window per-key rate limiter (in-memory, per server instance).
// On serverless hosts each instance keeps its own window, so the effective limit is
// "per device per instance" — good enough to stop a runaway logger loop.

export interface RateLimiter {
  /** true = allowed, false = over the limit */
  check(key: string): boolean;
}

export function createRateLimiter(opts: {
  limit: number;
  windowMs: number;
  now?: () => number;
  maxKeys?: number;
}): RateLimiter {
  const now = opts.now ?? Date.now;
  const maxKeys = opts.maxKeys ?? 10_000;
  const windows = new Map<string, { count: number; resetAt: number }>();

  return {
    check(key: string): boolean {
      const t = now();
      const rec = windows.get(key);
      if (!rec || t >= rec.resetAt) {
        if (windows.size >= maxKeys) {
          for (const [k, v] of windows) if (t >= v.resetAt) windows.delete(k);
          if (windows.size >= maxKeys) windows.delete(windows.keys().next().value as string);
        }
        windows.set(key, { count: 1, resetAt: t + opts.windowMs });
        return true;
      }
      if (rec.count >= opts.limit) return false;
      rec.count++;
      return true;
    },
  };
}

export const DEVICE_RATE_LIMIT_PER_MIN = 120;

/**
 * Optional distributed sliding-window rate check backed by Upstash Redis REST.
 * Returns `null` when Upstash env vars are not set or unreachable so callers
 * cleanly fall back to the local in-memory limiter.
 */
export async function checkDistributedRateLimit(
  key: string,
  limit: number,
  windowSec: number,
): Promise<boolean | null> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;

  try {
    const bucket = Math.floor(Date.now() / (windowSec * 1000));
    const redisKey = `rl:${key}:${bucket}`;
    const endpoint = `${url.replace(/\/$/, '')}/pipeline`;

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([
        ['INCR', redisKey],
        ['EXPIRE', redisKey, String(windowSec), 'NX'],
      ]),
      signal: AbortSignal.timeout(1500),
    });

    if (!res.ok) return null;
    const data = (await res.json()) as Array<{ result?: number }>;
    const count = Number(data?.[0]?.result);
    if (!Number.isFinite(count)) return null;
    return count <= limit;
  } catch {
    return null;
  }
}
