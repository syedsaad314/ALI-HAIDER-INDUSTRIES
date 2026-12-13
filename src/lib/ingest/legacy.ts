// Shared-key (x-weavesync-key) hardware ingest for WT32-ETH01 v1.4 nodes and Edge Gateway batches.
// Validates strictly with Zod, deduplicates msgId + (deviceId, bootId, seq) against replay attacks,
// updates localStore immediately for zero-latency LAN telemetry, and forwards best-effort to Supabase.
import { z } from 'zod';
import {
  autoRegisterLoom,
  formatDefaultMachineId,
  isSequenceDuplicate,
  updateLoomTelemetry,
  type StoredLiveState,
} from '@/lib/localStore';
import { safeEqual } from './auth';
import { getServiceSupabase } from '@/lib/supabase-admin';

export const LEGACY_KEY_HEADER = 'x-weavesync-key';
const MAX_DRIFT_MS = 24 * 60 * 60 * 1000;

function getSharedIngestKey(): string | undefined {
  return process.env.INGEST_API_KEY || process.env.LEGACY_INGEST_KEY;
}

export function isLegacyIngestEnabled(): boolean {
  return Boolean(getSharedIngestKey());
}

/** Constant-time check against INGEST_API_KEY / LEGACY_INGEST_KEY. */
export function isValidLegacyKey(provided: string | null): boolean {
  const expected = getSharedIngestKey();
  if (!expected) return false;
  return safeEqual(provided, expected);
}

// Bounded in-memory dedup for msgIds on local LAN / direct hardware frames
const recentMsgIds = new Set<string>();
const MAX_MSG_CACHE_SIZE = 10000;

export function clearLegacyReplayCache(): void {
  recentMsgIds.clear();
}

function isInMemoryDuplicate(msgId: string): boolean {
  if (recentMsgIds.has(msgId)) return true;
  if (recentMsgIds.size >= MAX_MSG_CACHE_SIZE) {
    const iter = recentMsgIds.values();
    for (let i = 0; i < 2000; i++) {
      const next = iter.next();
      if (next.done) break;
      recentMsgIds.delete(next.value);
    }
  }
  recentMsgIds.add(msgId);
  return false;
}

function isOutOfWindowTimestamp(ts: string | undefined, nowMs: number): boolean {
  if (!ts) return false;
  // Numeric uptime string from an un-synced LAN board is handled via server clock
  if (/^\d{1,12}$/.test(ts)) return false;
  const parsedMs = Date.parse(ts);
  if (Number.isNaN(parsedMs)) return true;
  return Math.abs(nowMs - parsedMs) > MAX_DRIFT_MS;
}

const HardwarePinFlag = z.union([z.number().int().min(0).max(1), z.boolean()]);

const PinHistoryItemSchema = z
  .object({
    pin: z.enum(['PI_STRT', 'PI_PP', 'PI_WD', 'PI_FD', 'PI_LD', 'PI_RES']),
    level: z.number().int().min(0).max(1).optional(),
    state: z.number().int().min(0).max(1).optional(),
    offsetMsFromStop: z.number().int().min(-3600000).max(3600000).optional(),
    ms: z.number().int().min(-3600000).max(3600000).optional(),
  })
  .strict();

const HardwarePinsSchema = z
  .object({
    piStrt: HardwarePinFlag,
    piPp: HardwarePinFlag.optional(),
    piWd: HardwarePinFlag.optional(),
    piFd: HardwarePinFlag.optional(),
    piLd: HardwarePinFlag.optional(),
    piRes: HardwarePinFlag.optional(),
    rawPinHistory: z.array(PinHistoryItemSchema).max(20).optional(),
  })
  .strict();

const SafeIdRegex = /^[A-Za-z0-9:_-]{1,64}$/;

const DirectHardwarePayloadSchema = z
  .object({
    deviceId: z.string().regex(SafeIdRegex, 'Invalid deviceId format').optional(),
    machineId: z.string().regex(SafeIdRegex, 'Invalid machineId format').optional(),
    gatewayId: z.string().max(64).optional(),
    rpm: z.number().nonnegative().max(2500).optional(),
    pins: HardwarePinsSchema.optional(),
    rawPins: HardwarePinsSchema.optional(),
    rawPinHistory: z.array(PinHistoryItemSchema).max(20).optional(),
    picksDelta: z.number().int().nonnegative().max(100000).optional(),
    picksTotal: z.number().int().nonnegative().optional(),
    totalPicks: z.number().int().nonnegative().optional(),
    ip: z.string().max(45).optional(),
    fw: z.string().max(32).optional(),
    firmware: z.string().max(32).optional(),
    msgId: z.string().regex(/^[A-Za-z0-9:._-]{4,128}$/).optional(),
    seq: z.number().int().nonnegative().optional(),
    bootId: z.number().int().nonnegative().optional(),
    ts: z.string().max(64).optional(),
    uptimeMs: z.number().int().nonnegative().optional(),
    since: z.string().max(64).optional(),
    stateAgeMs: z.number().int().nonnegative().optional(),
    stopCategory: z.enum(['WARP', 'FILLING', 'SELVEDGE', 'OTHER']).nullable().optional(),
    family: z.string().max(50).optional(),
    setRpm: z.number().positive().max(2000).optional(),
    weftDensity: z.number().positive().max(200).optional(),
  })
  .strict();

const LegacyEnvelopeSchema = z
  .object({
    schema: z.string().min(1).max(64),
    msgId: z.string().min(1).max(128),
    seq: z.number().int().nonnegative(),
    machineId: z.string().max(64).nullable().optional(),
    gatewayId: z.string().max(64).optional(),
    source: z.string().max(32).optional(),
    deviceId: z.string().max(64).nullable().optional(),
    ts: z.string().max(64),
    tsQuality: z.enum(['SYNCED', 'ESTIMATED']).optional(),
    replayed: z.boolean().optional(),
    data: z.record(z.string(), z.unknown()),
  })
  .strict();

const LegacyBatchSchema = z.union([
  z.array(LegacyEnvelopeSchema).max(500),
  z.object({ batch: z.array(LegacyEnvelopeSchema).max(500) }).strict(),
  z.object({ envelopes: z.array(LegacyEnvelopeSchema).max(500) }).strict(),
  DirectHardwarePayloadSchema,
]);

type Pins = z.infer<typeof HardwarePinsSchema>;
type StopCat = 'WARP' | 'FILLING' | 'SELVEDGE' | 'OTHER' | null;

function num(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function resolveSinceIso(since: string | undefined, stateAgeMs: number | undefined, nowMs: number): string | undefined {
  if (typeof stateAgeMs === 'number' && Number.isFinite(stateAgeMs)) {
    return new Date(nowMs - stateAgeMs).toISOString();
  }
  if (!since || /^\d+$/.test(since)) {
    return undefined;
  }
  const parsed = Date.parse(since);
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
}

async function syncFrameToSupabase(params: {
  deviceId: string;
  machineId: string;
  msgId: string;
  bootId?: number;
  seq?: number;
  family?: string;
  ipAddress?: string;
  firmwareVersion?: string;
  live: StoredLiveState;
}): Promise<void> {
  let supabase;
  try {
    supabase = getServiceSupabase();
  } catch {
    return;
  }
  if (!supabase) return;

  try {
    const { error: rpcErr } = await supabase.rpc('ingest_legacy_frame', {
      p_msg_id: params.msgId,
      p_device_id: params.deviceId,
      p_machine_id: params.machineId,
      p_family: params.family || 'Unassigned Model',
      p_ip_address: params.ipAddress ?? null,
      p_firmware_version: params.firmwareVersion ?? null,
      p_boot_id: params.bootId ?? null,
      p_seq: params.seq ?? null,
      p_state: params.live.state,
      p_stop_category: params.live.stop_category ?? null,
      p_since: params.live.since,
      p_rpm: params.live.rpm,
      p_total_picks: params.live.total_picks,
      p_meters_woven: params.live.meters_woven,
      p_raw_pins: params.live.raw_pins ?? {},
      p_last_ts: params.live.last_ts,
      p_updated_at: params.live.updated_at,
    });

    if (!rpcErr) return;

    if (rpcErr.code !== 'PGRST202') {
      console.error('[ingest/legacy] ingest_legacy_frame RPC failed:', rpcErr.code, rpcErr.message);
      return;
    }

    // Fallback when 009 migration has not been applied yet: inspect every Supabase { error } explicitly
    const { data: dupCheck, error: dupErr } = await supabase
      .from('ingested_messages')
      .select('msg_id')
      .eq('msg_id', params.msgId)
      .maybeSingle();
    if (dupErr) {
      console.error('[ingest/legacy] Replay lookup failed:', dupErr.code, dupErr.message);
    }
    if (dupCheck) return;

    const { error: loomErr } = await supabase.from('looms').upsert(
      {
        machine_id: params.machineId,
        device_id: params.deviceId,
        family: params.family || 'Unassigned Model',
        sources: ['LDL'],
        ip_address: params.ipAddress,
        firmware_version: params.firmwareVersion,
        status: params.live.state,
        last_heartbeat_at: params.live.updated_at,
      },
      { onConflict: 'machine_id' },
    );
    if (loomErr) {
      console.error('[ingest/legacy] looms upsert failed:', loomErr.code, loomErr.message);
      return;
    }

    const { error: liveErr } = await supabase.from('loom_live_state').upsert(
      {
        machine_id: params.machineId,
        device_id: params.deviceId,
        state: params.live.state,
        stop_category: params.live.stop_category,
        stop_id: null,
        since: params.live.since,
        rpm: params.live.rpm,
        total_picks: params.live.total_picks,
        meters_woven: params.live.meters_woven,
        raw_pins: params.live.raw_pins ?? {},
        last_ts: params.live.last_ts,
        updated_at: params.live.updated_at,
      },
      { onConflict: 'machine_id' },
    );
    if (liveErr) {
      console.error('[ingest/legacy] loom_live_state upsert failed:', liveErr.code, liveErr.message);
      return;
    }

    const { error: msgErr } = await supabase.from('ingested_messages').insert({
      msg_id: params.msgId,
      device_id: params.deviceId,
      machine_id: params.machineId,
      boot_id: params.bootId ?? null,
      seq: params.seq ?? null,
    });
    if (msgErr && msgErr.code !== '23505') {
      console.error('[ingest/legacy] ingested_messages insert failed:', msgErr.code, msgErr.message);
    }
  } catch (err: unknown) {
    console.error(
      '[ingest/legacy] Cloud telemetry sync failed (LAN store unaffected):',
      err instanceof Error ? err.message : String(err),
    );
  }
}

export interface LegacyProcessResult {
  status: number;
  body: Record<string, unknown>;
  syncedLives: Array<{
    deviceId: string;
    machineId: string;
    msgId: string;
    bootId?: number;
    seq?: number;
    family?: string;
    ipAddress?: string;
    firmwareVersion?: string;
    live: StoredLiveState;
  }>;
}

/** Synchronous processor (kept compatible with callers) + prepares cloud sync list. */
export function processLegacyBody(rawBody: unknown): [number, Record<string, unknown>] {
  const res = processLegacyBodyDetailed(rawBody);
  return [res.status, res.body];
}

export async function processLegacyBodyAsync(rawBody: unknown): Promise<[number, Record<string, unknown>]> {
  const res = processLegacyBodyDetailed(rawBody);
  if (res.status === 200 && res.syncedLives.length > 0) {
    await Promise.allSettled(res.syncedLives.map((item) => syncFrameToSupabase(item)));
  }
  return [res.status, res.body];
}

function processLegacyBodyDetailed(rawBody: unknown): LegacyProcessResult {
  const parsed = LegacyBatchSchema.safeParse(rawBody);
  if (!parsed.success) {
    return { status: 400, body: { success: false, error: 'Malformed payload' }, syncedLives: [] };
  }
  const validated = parsed.data;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // Direct WT32-ETH01 single hardware frame
  if (!Array.isArray(validated) && !('batch' in validated) && !('envelopes' in validated)) {
    const hItem = validated as z.infer<typeof DirectHardwarePayloadSchema>;

    if (isOutOfWindowTimestamp(hItem.ts, nowMs)) {
      return {
        status: 400,
        body: { success: false, error: 'Stale or invalid frame timestamp' },
        syncedLives: [],
      };
    }

    const deviceId = hItem.deviceId || 'WT32-ETH01-PILOT';
    const explicitMsgId = hItem.msgId;
    const msgId = explicitMsgId || `msg-${deviceId}-${hItem.bootId ?? 0}-${hItem.seq ?? nowMs}`;

    if (isInMemoryDuplicate(msgId) || (hItem.seq !== undefined && isSequenceDuplicate(deviceId, hItem.bootId, hItem.seq))) {
      return {
        status: 200,
        body: { success: true, processed: 0, deduplicated: 1, isDuplicate: true, msgId },
        syncedLives: [],
      };
    }

    const pins: Pins | undefined = hItem.pins || hItem.rawPins;
    if (!pins) {
      return { status: 400, body: { success: false, error: 'Missing pins' }, syncedLives: [] };
    }

    const registered = autoRegisterLoom({
      deviceId,
      machineId: hItem.machineId || formatDefaultMachineId(deviceId),
      family: hItem.family,
      ipAddress: hItem.ip,
      firmwareVersion: hItem.firmware || hItem.fw,
      setRpm: hItem.setRpm,
      weftDensity: hItem.weftDensity,
    });
    const machineId = registered.machine_id;

    const isRunning = pins.piStrt === 1 || pins.piStrt === true;
    const rpm = isRunning ? num(hItem.rpm) : 0;

    let detectedCategory: StopCat = null;
    if (!isRunning) {
      if (hItem.stopCategory) detectedCategory = hItem.stopCategory;
      else if (pins.piFd) detectedCategory = 'FILLING';
      else if (pins.piWd) detectedCategory = 'WARP';
      else if (pins.piLd) detectedCategory = 'SELVEDGE';
      else detectedCategory = 'OTHER';
    }

    const history = Array.isArray(pins.rawPinHistory) ? pins.rawPinHistory : hItem.rawPinHistory;

    const live = updateLoomTelemetry({
      machineId,
      deviceId,
      state: isRunning ? 'RUNNING' : 'STOPPED',
      stopCategory: detectedCategory,
      since: resolveSinceIso(hItem.since, hItem.stateAgeMs, nowMs),
      rpm,
      picksDelta: hItem.picksDelta,
      totalPicks: hItem.totalPicks ?? hItem.picksTotal,
      rawPins: {
        piStrt: Number(pins.piStrt || 0),
        piPp: Number(pins.piPp || 0),
        piWd: Number(pins.piWd || 0),
        piFd: Number(pins.piFd || 0),
        piLd: Number(pins.piLd || 0),
        piRes: Number(pins.piRes || 0),
        rawPinHistory: history,
      },
      seq: hItem.seq,
      bootId: hItem.bootId,
      ipAddress: hItem.ip,
      firmwareVersion: hItem.firmware || hItem.fw,
      timestamp: hItem.ts && !/^\d{1,12}$/.test(hItem.ts) ? hItem.ts : nowIso,
    });

    return {
      status: 200,
      body: {
        success: true,
        mode: 'LOCAL_LAN',
        processed: 1,
        deduplicated: 0,
        isDuplicate: false,
        machineId,
        deviceId,
        status: isRunning ? 'RUNNING' : 'STOPPED',
        stopCategory: detectedCategory,
      },
      syncedLives: [
        {
          deviceId,
          machineId,
          msgId,
          bootId: hItem.bootId,
          seq: hItem.seq,
          family: hItem.family,
          ipAddress: hItem.ip,
          firmwareVersion: hItem.firmware || hItem.fw,
          live,
        },
      ],
    };
  }

  const envelopes = Array.isArray(validated)
    ? validated
    : 'batch' in validated
      ? (validated as { batch: z.infer<typeof LegacyEnvelopeSchema>[] }).batch
      : (validated as { envelopes: z.infer<typeof LegacyEnvelopeSchema>[] }).envelopes;

  let processed = 0;
  let deduplicatedCount = 0;
  const syncedLives: LegacyProcessResult['syncedLives'] = [];

  for (const env of envelopes) {
    if (isInMemoryDuplicate(env.msgId)) {
      deduplicatedCount++;
      continue;
    }
    const deviceId = env.deviceId || `DEV-${env.machineId || 'UNKNOWN'}`;
    const registered = autoRegisterLoom({
      deviceId,
      machineId: env.machineId || formatDefaultMachineId(deviceId),
    });
    const machineId = registered.machine_id;

    const d = env.data as Record<string, unknown>;
    if (env.schema === 'ahi.loom.state/1.0') {
      const state = d.state === 'RUNNING' || d.state === 'STOPPED' || d.state === 'OFFLINE' ? d.state : 'OFFLINE';
      const live = updateLoomTelemetry({
        machineId,
        deviceId,
        state,
        stopCategory: (d.stopCategory as StopCat) || null,
        stopId: (d.stopId as string) || null,
        since: d.since as string | undefined,
        rpm: num(d.rpm),
        totalPicks: typeof d.picksTotal === 'number' ? d.picksTotal : undefined,
        seq: env.seq,
        timestamp: env.ts,
      });
      syncedLives.push({ deviceId, machineId, msgId: env.msgId, seq: env.seq, live });
    } else if (env.schema === 'ahi.loom.counters/1.0') {
      const rpmAvg = num(d.rpmAvgRunning);
      const live = updateLoomTelemetry({
        machineId,
        deviceId,
        state: rpmAvg > 0 ? 'RUNNING' : 'STOPPED',
        stopCategory: null,
        rpm: rpmAvg,
        picksDelta: num(d.picksDelta),
        totalPicks: typeof d.picksTotal === 'number' ? d.picksTotal : undefined,
        seq: env.seq,
        timestamp: env.ts,
      });
      syncedLives.push({ deviceId, machineId, msgId: env.msgId, seq: env.seq, live });
    }
    processed++;
  }

  return {
    status: 200,
    body: {
      success: true,
      processed,
      deduplicated: deduplicatedCount,
    },
    syncedLives,
  };
}
