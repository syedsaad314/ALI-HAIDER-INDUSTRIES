// src/lib/localStore.ts: In-Memory & On-Disk Production Store for Edge Gateway & Zero-Mock Local LAN Mode
// Maintains live state across Next.js API route invocations via global singleton,
// with automatic atomic disk persistence in data/local_store.json for 100% offline industrial reliability.

import fs from 'fs';
import path from 'path';

export interface StoredLoom {
  id: string;
  machine_id: string;
  device_id: string;
  loom_number: number | null;
  family: string;
  year_recorded?: string;
  article_name: string;
  sources: string[];
  set_rpm: number;
  weft_density_picks_per_cm: number;
  ip_address?: string;
  firmware_version?: string;
  status: 'RUNNING' | 'STOPPED' | 'OFFLINE';
  last_heartbeat_at: string;
  created_at: string;
}

export interface StoredRawPins {
  piStrt: number;
  piPp: number;
  piWd: number;
  piFd: number;
  piLd?: number;
  piRes?: number;
  rawPinHistory?: Array<{ pin: string; state?: number; level?: number; ms?: number; offsetMsFromStop?: number }>;
}

export interface StoredLiveState {
  machine_id: string;
  device_id: string;
  state: 'RUNNING' | 'STOPPED' | 'OFFLINE';
  stop_category: 'WARP' | 'FILLING' | 'SELVEDGE' | 'OTHER' | null;
  stop_id: string | null;
  since: string;
  rpm: number;
  total_picks: number;
  meters_woven: number;
  warp_tension_kn?: number;
  air_pressure_bar?: number;
  raw_pins?: StoredRawPins;
  operator_reason?: string | null;
  operator_note?: string | null;
  declared_by?: string | null;
  declared_at?: string | null;
  run_ms_shift?: number;
  stop_ms_shift?: number;
  picks_delta_shift?: number;
  efficiency_pct?: number;
  stops_shift?: {
    WARP: number;
    FILLING: number;
    SELVEDGE: number;
    OTHER: number;
  };
  last_ts: string;
  updated_at: string;
}

export interface StoredMinuteCounter {
  machine_id: string;
  window_start: string;
  window_end: string;
  picks_delta: number;
  picks_total: number;
  run_ms: number;
  stop_ms: number;
  offline_ms: number;
  stops_warp: number;
  stops_filling: number;
  stops_selvedge: number;
  stops_other: number;
  rpm_avg_running: number;
}

export interface StoredWeaver {
  id: string;
  fullName: string;
  employeeCode: string;
  shiftPreference: 'SHIFT_A' | 'SHIFT_B' | 'ROTATING';
  active: boolean;
  createdAt: string;
}

export interface StoredWeaverAssignment {
  machineId: string;
  weaverId: string;
  weaverName: string;
  shiftType: 'SHIFT_A' | 'SHIFT_B';
  assignedAt: string;
}

export interface StoredAuditLog {
  id: string;
  actor: string;
  action: string;
  targetTable: string;
  targetId: string;
  ipAddress: string;
  beforeState: Record<string, unknown> | null;
  afterState: Record<string, unknown> | null;
  createdAt: string;
}

interface LocalStoreState {
  looms: Map<string, StoredLoom>;
  liveStates: Map<string, StoredLiveState>;
  counters: StoredMinuteCounter[];
  deviceSeqMap: Map<string, number>;
  lastTickServerMs: Map<string, number>;
  weavers: Map<string, StoredWeaver>;
  weaverAssignments: Map<string, StoredWeaverAssignment>;
  auditLogs: StoredAuditLog[];
}

const DATA_DIR = path.join(process.cwd(), 'data');
const DATA_FILE = path.join(DATA_DIR, 'local_store.json');

function ensureDataDir() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
  } catch {
    // Non-fatal on read-only serverless filesystems
  }
}

function loadFromDisk(): Partial<LocalStoreState> {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      return {
        looms: new Map(parsed.looms || []),
        liveStates: new Map(parsed.liveStates || []),
        counters: parsed.counters || [],
        deviceSeqMap: new Map(parsed.deviceSeqMap || []),
        weavers: new Map(parsed.weavers || []),
        weaverAssignments: new Map(parsed.weaverAssignments || []),
        auditLogs: parsed.auditLogs || [],
      };
    }
  } catch (err) {
    console.warn('[LocalStore] Error reading local_store.json:', err);
  }
  return {};
}

let saveTimer: NodeJS.Timeout | null = null;
export function persistToDisk() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      ensureDataDir();
      const payload = {
        looms: Array.from(store.looms.entries()),
        liveStates: Array.from(store.liveStates.entries()),
        counters: store.counters.slice(-500),
        deviceSeqMap: Array.from(store.deviceSeqMap.entries()),
        weavers: Array.from(store.weavers.entries()),
        weaverAssignments: Array.from(store.weaverAssignments.entries()),
        auditLogs: store.auditLogs.slice(-200),
        savedAt: new Date().toISOString(),
      };
      const tmpFile = `${DATA_FILE}.tmp.${process.pid}.${Date.now()}`;
      try {
        fs.writeFileSync(tmpFile, JSON.stringify(payload, null, 2), 'utf8');
        fs.renameSync(tmpFile, DATA_FILE);
      } catch (writeErr) {
        try {
          if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
        } catch {
          // Ignore cleanup failure
        }
        throw writeErr;
      }
    } catch {
      // Non-fatal on read-only filesystems (e.g. Vercel serverless)
    }
  }, 100);
}

const globalStoreKey = Symbol.for('weavesync.localstore.v2');
const globalAny = globalThis as unknown as { [globalStoreKey]?: LocalStoreState };

if (!globalAny[globalStoreKey]) {
  const loaded = loadFromDisk();
  globalAny[globalStoreKey] = {
    looms: loaded.looms || new Map<string, StoredLoom>(),
    liveStates: loaded.liveStates || new Map<string, StoredLiveState>(),
    counters: loaded.counters || [],
    deviceSeqMap: loaded.deviceSeqMap || new Map<string, number>(),
    lastTickServerMs: new Map<string, number>(),
    weavers: loaded.weavers || new Map<string, StoredWeaver>(),
    weaverAssignments: loaded.weaverAssignments || new Map<string, StoredWeaverAssignment>(),
    auditLogs: loaded.auditLogs || [],
  };
}

const store = globalAny[globalStoreKey]!;

export const DEMO_MACHINE_ID = 'DEMO-0001';
const DEMO_DEVICE_ID = 'demo-device-0001';

export function isDemoMode(): boolean {
  return process.env.DEMO_MODE === 'true';
}

export function ensureDemoLoom(): void {
  if (!isDemoMode() || store.looms.has(DEMO_MACHINE_ID)) return;
  const now = new Date().toISOString();
  store.looms.set(DEMO_MACHINE_ID, {
    id: 'loom-demo-0001',
    machine_id: DEMO_MACHINE_ID,
    device_id: DEMO_DEVICE_ID,
    loom_number: null,
    family: 'OmniPlus 800',
    article_name: 'DEMO (not real data)',
    sources: ['DEMO'],
    set_rpm: 680,
    weft_density_picks_per_cm: 27.2,
    status: 'RUNNING',
    last_heartbeat_at: now,
    created_at: now,
  });
  store.liveStates.set(DEMO_MACHINE_ID, {
    machine_id: DEMO_MACHINE_ID,
    device_id: DEMO_DEVICE_ID,
    state: 'RUNNING',
    stop_category: null,
    stop_id: null,
    since: now,
    rpm: 675,
    total_picks: 0,
    meters_woven: 0,
    last_ts: now,
    updated_at: now,
  });
}

export function getLoomConnectionStatus(lastHeartbeatIso?: string | null): {
  status: 'ONLINE' | 'STALE' | 'OFFLINE';
  secondsAgo: number;
} {
  if (!lastHeartbeatIso) {
    return { status: 'OFFLINE', secondsAgo: 999999 };
  }
  const lastMs = new Date(lastHeartbeatIso).getTime();
  if (isNaN(lastMs)) {
    return { status: 'OFFLINE', secondsAgo: 999999 };
  }
  const secondsAgo = Math.max(0, Math.floor((Date.now() - lastMs) / 1000));
  if (secondsAgo < 15) return { status: 'ONLINE', secondsAgo };
  if (secondsAgo <= 60) return { status: 'STALE', secondsAgo };
  return { status: 'OFFLINE', secondsAgo };
}

export function formatDefaultMachineId(deviceId: string): string {
  const clean = deviceId.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (!clean) return 'PIC-UNKNOWN';
  const suffix = clean.slice(-4);
  return `Loom-Auto-${suffix}`;
}

export function findMachineIdByDeviceId(deviceId: string): string | null {
  for (const [mId, loom] of store.looms.entries()) {
    if (loom.device_id === deviceId) {
      return mId;
    }
  }
  return null;
}

export function autoRegisterLoom(params: {
  deviceId: string;
  machineId?: string;
  loomNumber?: number | null;
  family?: string;
  ipAddress?: string;
  firmwareVersion?: string;
  setRpm?: number;
  weftDensity?: number;
}): StoredLoom {
  const now = new Date().toISOString();
  const mappedByDevice = findMachineIdByDeviceId(params.deviceId);
  const machineId = mappedByDevice || params.machineId || formatDefaultMachineId(params.deviceId);

  let existing = store.looms.get(machineId);
  if (!existing) {
    let maxNum = 0;
    for (const l of store.looms.values()) {
      if (typeof l.loom_number === 'number' && l.loom_number > maxNum) {
        maxNum = l.loom_number;
      }
    }
    const nextLoomNum = params.loomNumber ?? (maxNum + 1);

    existing = {
      id: `loom-${machineId.toLowerCase()}`,
      machine_id: machineId,
      device_id: params.deviceId,
      loom_number: nextLoomNum,
      family: params.family || 'Unassigned Model',
      article_name: 'Standard Weave',
      sources: ['LDL'],
      set_rpm: params.setRpm || 650,
      weft_density_picks_per_cm: params.weftDensity || 27.2,
      ip_address: params.ipAddress,
      firmware_version: params.firmwareVersion || 'v2.4.0-v1.4board',
      status: 'RUNNING',
      last_heartbeat_at: now,
      created_at: now,
    };
    store.looms.set(machineId, existing);
  } else {
    existing.last_heartbeat_at = now;
    if (params.ipAddress) existing.ip_address = params.ipAddress;
    if (params.firmwareVersion) existing.firmware_version = params.firmwareVersion;
    if (params.setRpm) existing.set_rpm = params.setRpm;
    if (params.weftDensity) existing.weft_density_picks_per_cm = params.weftDensity;
    if (params.loomNumber !== undefined) existing.loom_number = params.loomNumber;
    if (params.family) existing.family = params.family;
  }

  persistToDisk();
  return existing;
}

export function isSequenceDuplicate(deviceId: string, bootId: number | undefined, seq: number | undefined): boolean {
  if (seq === undefined) return false;
  const key = `${deviceId}:${bootId ?? 0}`;
  const lastSeq = store.deviceSeqMap.get(key);
  if (lastSeq !== undefined && seq <= lastSeq) {
    return true;
  }
  return false;
}

export function updateLoomTelemetry(params: {
  machineId?: string;
  deviceId: string;
  state: 'RUNNING' | 'STOPPED' | 'OFFLINE';
  stopCategory: 'WARP' | 'FILLING' | 'SELVEDGE' | 'OTHER' | null;
  stopId?: string | null;
  since?: string;
  rpm: number;
  totalPicks?: number;
  picksDelta?: number;
  weftDensity?: number;
  warpTensionKn?: number;
  airPressureBar?: number;
  rawPins?: StoredRawPins;
  seq?: number;
  bootId?: number;
  ipAddress?: string;
  firmwareVersion?: string;
  timestamp?: string;
}): StoredLiveState {
  const serverNowMs = Date.now();
  const serverNowIso = new Date(serverNowMs).toISOString();
  const frameTs = params.timestamp || serverNowIso;

  const loom = autoRegisterLoom({
    deviceId: params.deviceId,
    machineId: params.machineId,
    ipAddress: params.ipAddress,
    firmwareVersion: params.firmwareVersion,
  });

  const resolvedMachineId = loom.machine_id;
  loom.last_heartbeat_at = serverNowIso;
  loom.status = params.state;

  const prevTickMs = store.lastTickServerMs.get(resolvedMachineId);
  store.lastTickServerMs.set(resolvedMachineId, serverNowMs);
  const deltaMs = prevTickMs ? Math.max(0, Math.min(60_000, serverNowMs - prevTickMs)) : 0;

  let live = store.liveStates.get(resolvedMachineId);
  const prevPicks = live?.total_picks || 0;
  const picksDelta = Math.max(0, params.picksDelta || 0);
  const newPicks =
    params.totalPicks !== undefined
      ? Math.max(prevPicks, params.totalPicks)
      : prevPicks + picksDelta;

  const weftDensity = loom.weft_density_picks_per_cm || 27.2;
  const metersWoven = Number((newPicks / (weftDensity * 100.0)).toFixed(1));

  if (!live) {
    const initStops = { WARP: 0, FILLING: 0, SELVEDGE: 0, OTHER: 0 };
    if (params.state === 'STOPPED' && params.stopCategory) {
      initStops[params.stopCategory] = 1;
    }
    const initRunMs = params.state === 'RUNNING' ? 5000 : 0;
    const initStopMs = params.state === 'STOPPED' ? 5000 : 0;

    live = {
      machine_id: resolvedMachineId,
      device_id: params.deviceId,
      state: params.state,
      stop_category: params.stopCategory,
      stop_id: params.stopId || (params.state === 'STOPPED' ? `stop-${serverNowMs}` : null),
      since: params.since || serverNowIso,
      rpm: params.state === 'RUNNING' ? params.rpm : 0,
      total_picks: newPicks,
      meters_woven: metersWoven,
      warp_tension_kn: params.warpTensionKn,
      air_pressure_bar: params.airPressureBar,
      raw_pins: params.rawPins,
      run_ms_shift: initRunMs,
      stop_ms_shift: initStopMs,
      picks_delta_shift: picksDelta || newPicks,
      efficiency_pct: initRunMs + initStopMs > 0 ? Number(((initRunMs / (initRunMs + initStopMs)) * 100).toFixed(1)) : undefined,
      stops_shift: initStops,
      last_ts: frameTs,
      updated_at: serverNowIso,
    };
  } else {
    const stateChanged = live.state !== params.state;
    const prevCategory = live.stop_category;
    const stops = live.stops_shift ?? { WARP: 0, FILLING: 0, SELVEDGE: 0, OTHER: 0 };

    if (params.state === 'STOPPED' && stateChanged && params.stopCategory) {
      stops[params.stopCategory] = (stops[params.stopCategory] || 0) + 1;
    } else if (
      params.state === 'STOPPED' &&
      !stateChanged &&
      prevCategory === 'OTHER' &&
      params.stopCategory &&
      params.stopCategory !== 'OTHER'
    ) {
      // Upgrade refined stop classification inside 1s window
      stops.OTHER = Math.max(0, (stops.OTHER || 0) - 1);
      stops[params.stopCategory] = (stops[params.stopCategory] || 0) + 1;
    }

    const nextRunMs = (live.run_ms_shift ?? 0) + (params.state === 'RUNNING' ? deltaMs : 0);
    const nextStopMs = (live.stop_ms_shift ?? 0) + (params.state === 'STOPPED' ? deltaMs : 0);
    const observedMs = nextRunMs + nextStopMs;

    live.state = params.state;
    live.stop_category = params.stopCategory;
    live.stop_id =
      params.stopId !== undefined
        ? params.stopId
        : stateChanged && params.state === 'STOPPED'
          ? `stop-${serverNowMs}`
          : live.stop_id;

    if (stateChanged) {
      live.since = params.since || serverNowIso;
      if (params.state === 'RUNNING') {
        live.operator_reason = null;
        live.operator_note = null;
        live.declared_at = null;
        live.declared_by = null;
      }
    }

    live.rpm = params.state === 'RUNNING' ? params.rpm : 0;
    live.total_picks = newPicks;
    live.meters_woven = metersWoven;
    live.run_ms_shift = nextRunMs;
    live.stop_ms_shift = nextStopMs;
    live.picks_delta_shift = (live.picks_delta_shift ?? 0) + picksDelta;
    live.efficiency_pct = observedMs > 0 ? Number(((nextRunMs / observedMs) * 100).toFixed(1)) : undefined;
    live.stops_shift = stops;

    if (params.warpTensionKn !== undefined) live.warp_tension_kn = params.warpTensionKn;
    if (params.airPressureBar !== undefined) live.air_pressure_bar = params.airPressureBar;
    if (params.rawPins) live.raw_pins = params.rawPins;
    live.last_ts = frameTs;
    live.updated_at = serverNowIso;
  }

  store.liveStates.set(resolvedMachineId, live);

  if (params.seq !== undefined) {
    const seqKey = `${params.deviceId}:${params.bootId ?? 0}`;
    store.deviceSeqMap.set(seqKey, params.seq);
  }

  persistToDisk();
  return live;
}

export function hasLoomNumberConflict(machineId: string, loomNumber: number): boolean {
  for (const [mId, l] of store.looms.entries()) {
    if (mId !== machineId && l.loom_number === loomNumber) {
      return true;
    }
  }
  return false;
}

export function configureLoom(params: {
  machineId: string;
  newMachineId?: string;
  loomNumber?: number | null;
  family?: string;
  articleName?: string;
  setRpm?: number;
  weftDensity?: number;
}): StoredLoom | null {
  const loom = store.looms.get(params.machineId);
  if (!loom) return null;

  if (params.newMachineId && params.newMachineId !== params.machineId) {
    if (store.looms.has(params.newMachineId)) {
      throw new Error(`Machine ID ${params.newMachineId} already exists`);
    }
    store.looms.delete(params.machineId);
    loom.machine_id = params.newMachineId;
    store.looms.set(params.newMachineId, loom);

    const live = store.liveStates.get(params.machineId);
    if (live) {
      store.liveStates.delete(params.machineId);
      live.machine_id = params.newMachineId;
      store.liveStates.set(params.newMachineId, live);
    }
  }

  const targetId = loom.machine_id;
  if (params.loomNumber !== undefined) loom.loom_number = params.loomNumber;
  if (params.family) loom.family = params.family;
  if (params.articleName) loom.article_name = params.articleName;
  if (params.setRpm) loom.set_rpm = params.setRpm;
  if (params.weftDensity) {
    loom.weft_density_picks_per_cm = params.weftDensity;
    const live = store.liveStates.get(targetId);
    if (live) {
      live.meters_woven = Number((live.total_picks / (params.weftDensity * 100.0)).toFixed(1));
    }
  }

  persistToDisk();
  return loom;
}

export function assignStopReason(params: {
  machineId: string;
  reasonCode: string;
  notes?: string;
  declaredBy?: string;
}): boolean {
  const state = store.liveStates.get(params.machineId);
  if (!state) return false;

  state.operator_reason = params.reasonCode;
  state.operator_note = params.notes || null;
  state.declared_by = params.declaredBy || 'Floor Operator';
  state.declared_at = new Date().toISOString();
  state.updated_at = new Date().toISOString();

  store.liveStates.set(params.machineId, state);
  persistToDisk();
  return true;
}

export function recordAuditEntry(entry: Omit<StoredAuditLog, 'id' | 'createdAt'>): StoredAuditLog {
  const row: StoredAuditLog = {
    id: `audit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    ...entry,
    createdAt: new Date().toISOString(),
  };
  store.auditLogs.push(row);
  if (store.auditLogs.length > 500) {
    store.auditLogs.splice(0, store.auditLogs.length - 500);
  }
  persistToDisk();
  return row;
}

export function listAuditLogs(): StoredAuditLog[] {
  return [...store.auditLogs];
}

export function upsertWeaver(params: {
  id?: string;
  fullName: string;
  employeeCode: string;
  shiftPreference?: 'SHIFT_A' | 'SHIFT_B' | 'ROTATING';
}): StoredWeaver {
  const id = params.id || `weaver-${params.employeeCode.toLowerCase()}`;
  const existing = store.weavers.get(id);
  const weaver: StoredWeaver = {
    id,
    fullName: params.fullName,
    employeeCode: params.employeeCode,
    shiftPreference: params.shiftPreference || existing?.shiftPreference || 'ROTATING',
    active: true,
    createdAt: existing?.createdAt || new Date().toISOString(),
  };
  store.weavers.set(id, weaver);
  persistToDisk();
  return weaver;
}

export function assignWeaverToLoom(params: {
  machineId: string;
  weaverId: string;
  shiftType: 'SHIFT_A' | 'SHIFT_B';
}): StoredWeaverAssignment | null {
  if (!store.looms.has(params.machineId)) return null;
  const weaver = store.weavers.get(params.weaverId);
  if (!weaver) return null;

  const key = `${params.machineId}:${params.shiftType}`;
  const assignment: StoredWeaverAssignment = {
    machineId: params.machineId,
    weaverId: weaver.id,
    weaverName: weaver.fullName,
    shiftType: params.shiftType,
    assignedAt: new Date().toISOString(),
  };
  store.weaverAssignments.set(key, assignment);
  persistToDisk();
  return assignment;
}

export function getWeaverState() {
  return {
    weavers: Array.from(store.weavers.values()),
    assignments: Array.from(store.weaverAssignments.values()),
  };
}

export function getLocalStoreSnapshot() {
  ensureDemoLoom();

  const loomsList: Array<
    StoredLoom & {
      liveState: StoredLiveState;
      connectionStatus: 'ONLINE' | 'STALE' | 'OFFLINE';
      secondsAgo: number;
    }
  > = [];

  for (const [mId, loom] of store.looms.entries()) {
    const isDemo = isDemoMode() && mId === DEMO_MACHINE_ID;
    if (isDemo) {
      loom.last_heartbeat_at = new Date().toISOString();
    }

    const live = store.liveStates.get(mId) || {
      machine_id: mId,
      device_id: loom.device_id,
      state: 'OFFLINE' as const,
      stop_category: null,
      stop_id: null,
      since: loom.last_heartbeat_at || loom.created_at,
      rpm: 0,
      total_picks: 0,
      meters_woven: 0,
      last_ts: loom.last_heartbeat_at || loom.created_at,
      updated_at: loom.last_heartbeat_at || loom.created_at,
    };

    if (isDemo) {
      live.last_ts = loom.last_heartbeat_at;
      live.updated_at = loom.last_heartbeat_at;
    }

    const conn = getLoomConnectionStatus(loom.last_heartbeat_at);
    const effectiveState: 'RUNNING' | 'STOPPED' | 'OFFLINE' =
      conn.status === 'OFFLINE' ? 'OFFLINE' : live.state;
    const effectiveRpm = conn.status === 'OFFLINE' ? 0 : live.rpm;

    loomsList.push({
      ...loom,
      status: effectiveState,
      liveState: {
        ...live,
        state: effectiveState,
        rpm: effectiveRpm,
      },
      connectionStatus: conn.status,
      secondsAgo: conn.secondsAgo,
    });
  }

  const totalLooms = loomsList.length;
  const runningCount = loomsList.filter((l) => l.liveState.state === 'RUNNING').length;
  const stoppedCount = loomsList.filter((l) => l.liveState.state === 'STOPPED').length;
  const offlineCount = loomsList.filter((l) => l.liveState.state === 'OFFLINE').length;

  let sumRunMs = 0;
  let sumObservedMs = 0;
  let totalMeters = 0;

  for (const l of loomsList) {
    totalMeters += l.liveState.meters_woven || 0;
    const runMs = l.liveState.run_ms_shift ?? 0;
    const stopMs = l.liveState.stop_ms_shift ?? 0;
    sumRunMs += runMs;
    sumObservedMs += runMs + stopMs;
  }

  const avgEfficiency =
    totalLooms > 0 && sumObservedMs > 0
      ? Number(((sumRunMs / sumObservedMs) * 100).toFixed(1))
      : null;

  return {
    success: true,
    mode: 'LOCAL_LAN' as const,
    totalLooms,
    runningCount,
    stoppedCount,
    offlineCount,
    avgEfficiency,
    totalMeters: Number(totalMeters.toFixed(1)),
    serverTime: new Date().toISOString(),
    looms: loomsList,
  };
}

export function clearTestLoom(machineIdOrDeviceId: string): boolean {
  for (const [mId, l] of store.looms.entries()) {
    if (mId === machineIdOrDeviceId || l.device_id === machineIdOrDeviceId) {
      store.looms.delete(mId);
      store.liveStates.delete(mId);
      store.lastTickServerMs.delete(mId);
      persistToDisk();
      return true;
    }
  }
  return false;
}

export function clearAllLooms(): void {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  store.looms.clear();
  store.liveStates.clear();
  store.counters = [];
  store.deviceSeqMap.clear();
  store.lastTickServerMs.clear();
  store.auditLogs = [];
  store.weaverAssignments.clear();
  store.weavers.clear();
  try {
    if (fs.existsSync(DATA_FILE)) {
      fs.unlinkSync(DATA_FILE);
    }
  } catch {
    // Ignore cleanup errors
  }
}
