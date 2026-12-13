import { outbox, OutboxRow } from './outbox';
import { supabase } from './index';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface ForwarderMetrics {
  totalForwarded: number;
  totalFailed: number;
  lastBatchTimeMs: number;
  lastSuccessfulForwardTs: string | null;
  isOnline: boolean;
  circuitState: CircuitState;
  consecutiveFailures: number;
}

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_OPEN_MS = 30_000;
const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;

export class TelemetryForwarder {
  private isRunning = false;
  private isFlushing = false;
  private timer: NodeJS.Timeout | null = null;
  private circuitOpenedAtMs = 0;
  private nextAllowedAttemptAtMs = 0;

  private metrics: ForwarderMetrics = {
    totalForwarded: 0,
    totalFailed: 0,
    lastBatchTimeMs: 0,
    lastSuccessfulForwardTs: null,
    isOnline: false,
    circuitState: 'CLOSED',
    consecutiveFailures: 0,
  };

  public start(intervalMs = 1000): void {
    if (this.isRunning) return;
    this.isRunning = true;
    console.info(`[FORWARDER] Telemetry forwarder started (interval=${intervalMs}ms)`);
    this.timer = setInterval(() => {
      void this.flush();
    }, intervalMs);
  }

  private recordSuccess(count: number, startTime: number): void {
    this.metrics.consecutiveFailures = 0;
    this.metrics.circuitState = 'CLOSED';
    this.nextAllowedAttemptAtMs = 0;
    this.metrics.isOnline = true;
    this.metrics.totalForwarded += count;
    this.metrics.lastSuccessfulForwardTs = new Date().toISOString();
    this.metrics.lastBatchTimeMs = Date.now() - startTime;
  }

  private recordFailure(rows: OutboxRow[], reason: string): void {
    this.metrics.isOnline = false;
    this.metrics.totalFailed += rows.length;
    this.metrics.consecutiveFailures += 1;

    if (this.metrics.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
      this.metrics.circuitState = 'OPEN';
      this.circuitOpenedAtMs = Date.now();
    }

    const exp = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, Math.min(6, this.metrics.consecutiveFailures)));
    const jitter = Math.floor(Math.random() * 500);
    this.nextAllowedAttemptAtMs = Date.now() + exp + jitter;

    for (const row of rows) {
      outbox.markFailed(row, reason);
    }
    console.warn(`[FORWARDER] Cloud dispatch deferred (${reason}); circuit=${this.metrics.circuitState}`);
  }

  private async dispatchViaHttpBridge(pending: OutboxRow[]): Promise<number[] | null> {
    const appUrl = process.env.APP_URL || process.env.WEAVESYNC_CLOUD_URL;
    const ingestKey = process.env.INGEST_API_KEY || process.env.LEGACY_INGEST_KEY;
    if (!appUrl || !ingestKey) return null;

    const target = `${appUrl.replace(/\/$/, '')}/api/ingest/v1/batch`;
    const envelopes: unknown[] = [];
    const validRows: OutboxRow[] = [];

    for (const row of pending) {
      try {
        envelopes.push(JSON.parse(row.payload));
        validRows.push(row);
      } catch (err: unknown) {
        outbox.moveToDlq(row, `JSON parse failure: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (envelopes.length === 0) return [];

    const response = await fetch(target, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-weavesync-key': ingestKey,
      },
      body: JSON.stringify({ envelopes }),
      signal: AbortSignal.timeout(5000),
    });

    if (response.status === 400) {
      for (const row of validRows) {
        outbox.moveToDlq(row, 'HTTP 400 permanently rejected by cloud endpoint');
      }
      return [];
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    return validRows.map((r) => r.id);
  }

  public async flush(): Promise<void> {
    if (this.isFlushing) return;
    const now = Date.now();

    if (this.metrics.circuitState === 'OPEN') {
      if (now - this.circuitOpenedAtMs < CIRCUIT_OPEN_MS) {
        return;
      }
      this.metrics.circuitState = 'HALF_OPEN';
    }
    if (now < this.nextAllowedAttemptAtMs) {
      return;
    }

    const pending = outbox.getPending(50);
    if (pending.length === 0) return;

    this.isFlushing = true;
    const startTime = Date.now();

    try {
      // 1. Prefer Next.js HTTP bridge when APP_URL + INGEST_API_KEY are configured
      const httpAckIds = await this.dispatchViaHttpBridge(pending);
      if (httpAckIds !== null) {
        outbox.markSent(httpAckIds);
        this.recordSuccess(httpAckIds.length, startTime);
        return;
      }

      if (!supabase) {
        this.metrics.isOnline = false;
        this.metrics.lastBatchTimeMs = Date.now() - startTime;
        return;
      }

      // 2. Fallback: direct Supabase batch upsert
      const stateEnvelopes: Array<{ id: number; data: Record<string, unknown>; ts: string; machineId: string; deviceId: string }> = [];
      const counterEnvelopes: Array<{ id: number; data: Record<string, unknown>; ts: string; machineId: string; source: string }> = [];
      const genericIds: number[] = [];

      for (const row of pending) {
        try {
          const parsed = JSON.parse(row.payload) as Record<string, unknown>;
          const data = (parsed.data || {}) as Record<string, unknown>;
          if (row.schema === 'ahi.loom.state/1.0') {
            stateEnvelopes.push({
              id: row.id,
              data,
              ts: String(parsed.ts || row.created_at),
              machineId: String(parsed.machineId || row.machine_id),
              deviceId: String(parsed.deviceId || 'LDL-NODE'),
            });
          } else if (row.schema === 'ahi.loom.counters/1.0') {
            counterEnvelopes.push({
              id: row.id,
              data,
              ts: String(parsed.ts || row.created_at),
              machineId: String(parsed.machineId || row.machine_id),
              source: String(parsed.source || row.source),
            });
          } else {
            genericIds.push(row.id);
          }
        } catch (err: unknown) {
          outbox.moveToDlq(row, `JSON parse error: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      const successfulIds: number[] = [...genericIds];
      if (stateEnvelopes.length > 0) {
        const rows = stateEnvelopes.map((e) => ({
          machine_id: e.machineId,
          device_id: e.deviceId,
          state: e.data.state,
          stop_category: e.data.stopCategory ?? null,
          stop_id: e.data.stopId ?? null,
          since: e.data.since || e.ts,
          rpm: e.data.rpm ?? 0,
          last_ts: e.ts,
          replayed: false,
          updated_at: new Date().toISOString(),
        }));

        const { error } = await supabase
          .from('loom_live_state')
          .upsert(rows, { onConflict: 'machine_id' })
          .abortSignal(AbortSignal.timeout(5000));
        if (error) throw error;
        stateEnvelopes.forEach((e) => successfulIds.push(e.id));
      }

      if (counterEnvelopes.length > 0) {
        const rows = counterEnvelopes.map((e) => {
          const stops = (e.data.stops || {}) as Record<string, number>;
          return {
            machine_id: e.machineId,
            window_start: e.data.windowStart,
            window_end: e.data.windowEnd,
            picks_delta: e.data.picksDelta,
            picks_total: e.data.picksTotal,
            run_ms: e.data.runMs,
            stop_ms: e.data.stopMs,
            offline_ms: e.data.offlineMs,
            stops_warp: stops.WARP || 0,
            stops_filling: stops.FILLING || 0,
            stops_selvedge: stops.SELVEDGE || 0,
            stops_other: stops.OTHER || 0,
            rpm_avg_running: e.data.rpmAvgRunning || 0,
            source: e.source,
            created_at: new Date().toISOString(),
          };
        });

        const { error } = await supabase
          .from('loom_minute_counters')
          .upsert(rows, { onConflict: 'machine_id, window_start' })
          .abortSignal(AbortSignal.timeout(5000));
        if (error) throw error;
        counterEnvelopes.forEach((e) => successfulIds.push(e.id));
      }

      outbox.markSent(successfulIds);
      this.recordSuccess(successfulIds.length, startTime);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.recordFailure(pending, msg);
    } finally {
      this.isFlushing = false;
    }
  }

  public getMetrics(): ForwarderMetrics {
    return { ...this.metrics };
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.isRunning = false;
  }
}

export const forwarder = new TelemetryForwarder();
