import { createClient } from '@supabase/supabase-js';
import * as dotenv from 'dotenv';
import {
  startDeviceDrivers,
  liveHardwareLooms,
  setGatewayMode,
} from './mock-devices';
import { outbox } from './outbox';
import { TelemetryCollector } from './collector';
import { forwarder } from './forwarder';

dotenv.config();

const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

export const supabase = supabaseUrl && supabaseKey ? createClient(supabaseUrl, supabaseKey) : null;

export type GatewayMode = 'SIM' | 'HYBRID' | 'LIVE';
const rawMode = (process.env.GATEWAY_MODE || 'LIVE').toUpperCase();
export const GATEWAY_MODE: GatewayMode =
  rawMode === 'SIM' || rawMode === 'HYBRID' || rawMode === 'LIVE' ? rawMode : 'LIVE';
export const HTTP_PORT = Number(process.env.EDGE_GATEWAY_HTTP_PORT || 4841);

setGatewayMode(GATEWAY_MODE);

export type SourceKind = 'LDL' | 'BICOM_ETH' | 'BICOM_OPCUA' | 'BICOM_SERIAL' | 'SENSOR_KIT' | 'GATEWAY' | 'SIM';
export type StopCategory = 'WARP' | 'FILLING' | 'SELVEDGE' | 'OTHER';
export type LoomStateKind = 'RUNNING' | 'STOPPED' | 'OFFLINE' | 'UNKNOWN';
export type LoomFamily = 'OmniPlus-i' | 'OmniPlus Summum' | 'OmniPlus 800';

export interface LoomStateData {
  state: LoomStateKind;
  stopCategory: StopCategory | null;
  stopId: string | null;
  since: string;
  rpm: number;
}

export interface LoomCountersData {
  windowStart: string;
  windowEnd: string;
  picksDelta: number;
  picksTotal: number;
  runMs: number;
  stopMs: number;
  offlineMs: number;
  stops: {
    WARP: number;
    FILLING: number;
    SELVEDGE: number;
    OTHER: number;
  };
  rpmAvgRunning: number;
}

export interface CanonicalEnvelope<T = unknown> {
  schema: string;
  msgId: string;
  seq: number;
  machineId: string | null;
  gatewayId: string;
  source: SourceKind;
  deviceId: string | null;
  ts: string;
  tsQuality: 'SYNCED' | 'ESTIMATED';
  replayed: boolean;
  data: T;
}

export interface LoomDeviceState {
  machineId: string;
  loomNumber: number;
  family: LoomFamily;
  sources: SourceKind[];
  setRpm: number;
  weftDensityPicksPerCm: number;
  ipAddress: string;
  state: LoomStateKind;
  stopCategory: StopCategory | null;
  stopId: string | null;
  since: string;
  rpm: number;
  totalPicks: number;
  minutePicksAccumulator: number;
  minuteRunMs: number;
  minuteStopMs: number;
  minuteStops: {
    WARP: number;
    FILLING: number;
    SELVEDGE: number;
    OTHER: number;
  };
  warpTensionKn: number;
  airPressureBar: number;
  lastSeq: number;
  isLiveHardware?: boolean;
}

const telemetryCache = {
  looms: new Map<string, LoomDeviceState>(),
};

export function updateLoomCache(data: LoomDeviceState): void {
  telemetryCache.looms.set(data.machineId, data);
}

export function updateAmbientCache(): void {
  // Placeholder retained for collector driver compatibility; no fake ambient values generated.
}

export function updateSolarCache(): void {
  // Solar telemetry removed per zero-mock specification.
}

let collector: TelemetryCollector | null = null;
let heartbeatTimer: NodeJS.Timeout | null = null;
let shiftCronTimer: NodeJS.Timeout | null = null;
let shiftReportLock = false;
let lastShiftTriggeredKey = '';

function startHeartbeatLoop(): void {
  let tick = 0;
  heartbeatTimer = setInterval(() => {
    tick++;
    if (tick % 15 !== 0) return;

    const now = new Date().toISOString();
    const allCached = Array.from(telemetryCache.looms.values());
    const runningCount = allCached.filter((l) => l.state === 'RUNNING').length;
    const stats = outbox.getStats();

    if (supabase) {
      void supabase
        .from('gateway_health')
        .upsert(
          {
            gateway_id: 'AHI-GW-01',
            last_seen_at: now,
            status: stats.integrityOk ? 'ONLINE' : 'DEGRADED',
            connected_devices: allCached.length,
            metadata: {
              uptimeSeconds: tick,
              mode: GATEWAY_MODE,
              activeLooms: runningCount,
              liveHardwareLooms: Array.from(liveHardwareLooms),
              outboxPending: stats.pendingCount,
              outboxDlq: stats.dlqCount,
            },
          },
          { onConflict: 'gateway_id' },
        )
        .then(undefined, () => undefined);
    }

    console.info(
      `[HEARTBEAT] AHI-GW-01 | Mode:${GATEWAY_MODE} | ActiveLooms:${allCached.length} | Pending:${stats.pendingCount} | DLQ:${stats.dlqCount}`,
    );
  }, 1000);
}

function startShiftReportScheduler(): void {
  shiftCronTimer = setInterval(() => {
    const now = new Date();
    const pkt = new Date(now.getTime() + 5 * 3600 * 1000);
    const hour = pkt.getUTCHours();
    const minute = pkt.getUTCMinutes();
    const dateKey = pkt.toISOString().slice(0, 10);

    // Trigger strictly at 08:00 PKT and 20:00 PKT with overlap lock
    if ((hour === 8 || hour === 20) && minute === 0) {
      const slotKey = `${dateKey}-${hour}`;
      if (slotKey === lastShiftTriggeredKey || shiftReportLock) return;

      lastShiftTriggeredKey = slotKey;
      shiftReportLock = true;
      const appUrl = process.env.APP_URL || 'http://127.0.0.1:3000';
      const cronSecret = process.env.CRON_SECRET;

      const headers: Record<string, string> = {};
      if (cronSecret) headers.Authorization = `Bearer ${cronSecret}`;

      void fetch(`${appUrl.replace(/\/$/, '')}/api/cron/shift-report`, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(10_000),
      })
        .then((res) => {
          console.info(`[SHIFT-CRON] Triggered ${slotKey} -> HTTP ${res.status}`);
        })
        .catch((err: unknown) => {
          console.warn('[SHIFT-CRON] Dispatch warning:', err instanceof Error ? err.message : err);
        })
        .finally(() => {
          shiftReportLock = false;
        });
    }
  }, 30_000);
}

async function main(): Promise<void> {
  console.info(`[GATEWAY] Starting WeaveSync SCADA Edge Gateway (mode=${GATEWAY_MODE}, port=${HTTP_PORT})`);

  outbox.init(process.env.SQLITE_DB_PATH);

  if (GATEWAY_MODE !== 'LIVE') {
    startDeviceDrivers();
  }

  collector = new TelemetryCollector({
    httpPort: HTTP_PORT,
    mode: GATEWAY_MODE,
  });
  collector.start();

  forwarder.start(1000);
  startHeartbeatLoop();
  startShiftReportScheduler();
}

const handleShutdown = (signal: string) => {
  console.info(`[GATEWAY] Received ${signal}; shutting down.`);
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (shiftCronTimer) clearInterval(shiftCronTimer);
  if (collector) collector.stop();
  forwarder.stop();
  outbox.close();
  process.exit(0);
};

process.on('SIGINT', () => handleShutdown('SIGINT'));
process.on('SIGTERM', () => handleShutdown('SIGTERM'));

if (require.main === module) {
  main().catch((err) => {
    console.error('Fatal error in Edge Gateway:', err);
    process.exit(1);
  });
}
