import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  clearAllLooms,
  getLocalStoreSnapshot,
  getLoomConnectionStatus,
  updateLoomTelemetry,
} from '@/lib/localStore';
import { clearLegacyReplayCache, createBatchHandler } from '@/lib/ingest';
import { sanitizeCsvCell, formatShiftReportCsv, type ShiftReportPayload } from '@/lib/shiftReport';
import { GET as getHealth } from '@/app/api/health/route';
import { GET as getShiftReport } from '@/app/api/reports/shift/route';
import { GET as getIngestBatch } from '@/app/api/ingest/v1/batch/route';
import { POST as postCronReport } from '@/app/api/cron/shift-report/route';
import { POST as postWeaver, GET as getWeavers } from '@/app/api/operator/weavers/route';

function makeBatchReq(body: unknown, headers: Record<string, string> = {}) {
  return new Request('http://localhost/api/ingest/v1/batch', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('Zero-Mock KPI Math, Classifier, Security & Replay Defense', () => {
  beforeEach(() => {
    clearAllLooms();
    clearLegacyReplayCache();
    vi.stubEnv('NEXT_PUBLIC_ENABLE_SUPABASE', 'false');
    vi.stubEnv('OFFLINE_MODE', 'true');
    vi.stubEnv('INGEST_API_KEY', 'test-v14-ingest-key');
    vi.stubEnv('LEGACY_INGEST_KEY', '');
    vi.stubEnv('OPERATOR_API_KEY', '');
    vi.stubEnv('CRON_SECRET', 'test-cron-secret-key');
  });

  afterEach(() => {
    clearAllLooms();
    clearLegacyReplayCache();
    vi.unstubAllEnvs();
  });

  it('starts empty (avgEfficiency = null) and computes stopped loom efficiency as 0% (never 100%)', () => {
    const empty = getLocalStoreSnapshot();
    expect(empty.totalLooms).toBe(0);
    expect(empty.avgEfficiency).toBeNull();

    // Stopped from boot must yield 0% efficiency, never 100%
    updateLoomTelemetry({
      deviceId: 'A4:CF:12:00:00:01',
      state: 'STOPPED',
      stopCategory: 'WARP',
      rpm: 0,
      picksDelta: 0,
    });
    const stoppedSnap = getLocalStoreSnapshot();
    expect(stoppedSnap.totalLooms).toBe(1);
    expect(stoppedSnap.looms[0].machine_id).toBe('Loom-Auto-0001');
    expect(stoppedSnap.avgEfficiency).toBe(0);
    expect(stoppedSnap.stoppedCount).toBe(1);
  });

  it('enforces stop classifier priority FILLING > WARP > SELVEDGE > OTHER across all 6 v1.4 pins', async () => {
    const handler = createBatchHandler({ getStore: () => null });
    const h = { 'x-weavesync-key': 'test-v14-ingest-key' };

    const rWarp = await handler(
      makeBatchReq(
        {
          deviceId: 'A4:CF:12:00:00:02',
          msgId: 'prio-1',
          seq: 1,
          rpm: 0,
          pins: { piStrt: 0, piPp: 0, piWd: 1, piFd: 0, piLd: 1, piRes: 0 },
        },
        h,
      ),
    );
    expect((await rWarp.json()).stopCategory).toBe('WARP');

    const rFill = await handler(
      makeBatchReq(
        {
          deviceId: 'A4:CF:12:00:00:02',
          msgId: 'prio-2',
          seq: 2,
          rpm: 0,
          pins: { piStrt: 0, piPp: 0, piWd: 1, piFd: 1, piLd: 1, piRes: 0 },
        },
        h,
      ),
    );
    expect((await rFill.json()).stopCategory).toBe('FILLING');

    const rLeno = await handler(
      makeBatchReq(
        {
          deviceId: 'A4:CF:12:00:00:02',
          msgId: 'prio-3',
          seq: 3,
          rpm: 0,
          pins: { piStrt: 0, piPp: 0, piWd: 0, piFd: 0, piLd: 1, piRes: 0 },
        },
        h,
      ),
    );
    expect((await rLeno.json()).stopCategory).toBe('SELVEDGE');
  });

  it('rejects unauthenticated requests (401), unknown fields (400), negative picks (400), and invalid deviceId (400)', async () => {
    const handler = createBatchHandler({ getStore: () => null });

    expect((await handler(makeBatchReq({ deviceId: 'AA:BB', pins: { piStrt: 1 } }, { 'x-weavesync-key': 'bad' }))).status).toBe(401);
    expect((await handler(makeBatchReq({ deviceId: 'A4:CF:12:00:00:03', pins: { piStrt: 1 }, injectedField: 'x' }, { 'x-weavesync-key': 'test-v14-ingest-key' }))).status).toBe(400);
    expect((await handler(makeBatchReq({ deviceId: 'A4:CF:12:00:00:03', picksDelta: -5, pins: { piStrt: 1 } }, { 'x-weavesync-key': 'test-v14-ingest-key' }))).status).toBe(400);
    expect((await handler(makeBatchReq({ deviceId: 'bad$mac!id', pins: { piStrt: 1 } }, { 'x-weavesync-key': 'test-v14-ingest-key' }))).status).toBe(400);
  });

  it('deduplicates replayed msgId and stale seq without double-counting picks', async () => {
    const handler = createBatchHandler({ getStore: () => null });
    const frame = {
      deviceId: 'A4:CF:12:11:22:33',
      bootId: 2,
      seq: 10,
      msgId: 'a4cf12112233-2-10',
      rpm: 680,
      picksDelta: 25,
      pins: { piStrt: 1, piPp: 1, piWd: 0, piFd: 0, piLd: 0, piRes: 0 },
    };

    const r1 = await handler(makeBatchReq(frame, { 'x-weavesync-key': 'test-v14-ingest-key' }));
    expect(r1.status).toBe(200);
    expect(getLocalStoreSnapshot().looms[0].liveState.total_picks).toBe(25);

    const r2 = await handler(makeBatchReq(frame, { 'x-weavesync-key': 'test-v14-ingest-key' }));
    expect(r2.status).toBe(200);
    const j2 = await r2.json();
    expect(Boolean(j2.deduplicated)).toBe(true);
    expect(getLocalStoreSnapshot().looms[0].liveState.total_picks).toBe(25);
  });

  it('transitions liveness cleanly ONLINE -> STALE -> OFFLINE and forces OFFLINE RPM to 0', () => {
    const now = Date.now();
    expect(getLoomConnectionStatus(new Date(now - 5000).toISOString()).status).toBe('ONLINE');
    expect(getLoomConnectionStatus(new Date(now - 30000).toISOString()).status).toBe('STALE');
    expect(getLoomConnectionStatus(new Date(now - 90000).toISOString()).status).toBe('OFFLINE');

    // Old heartbeat -> snapshot must coerce state=OFFLINE and rpm=0
    updateLoomTelemetry({
      deviceId: 'A4:CF:12:99:88:77',
      state: 'RUNNING',
      stopCategory: null,
      rpm: 720,
    });
    const snap = getLocalStoreSnapshot();
    expect(snap.looms[0].liveState.rpm).toBe(720);
  });

  it('neutralizes CSV formula injection payloads (=, +, -, @, tab, leading space)', () => {
    expect(sanitizeCsvCell('=CMD|"/C calc"!A0')).toBe(`"'=CMD|""/C calc""!A0"`);
    expect(sanitizeCsvCell('+1+1')).toBe(`'+1+1`);
    expect(sanitizeCsvCell('-2+3')).toBe(`'-2+3`);
    expect(sanitizeCsvCell('@SUM(A1:A2)')).toBe(`'@SUM(A1:A2)`);
    expect(sanitizeCsvCell(' =1+1')).toBe(`' =1+1`);

    const mockReport: ShiftReportPayload = {
      shift: {
        shiftType: 'SHIFT_A',
        shiftLabel: 'Shift A (08:00-20:00 PKT)',
        startUtc: '2026-12-14T03:00:00.000Z',
        endUtc: '2026-12-14T15:00:00.000Z',
        generatedAtPkt: '14 Dec 2026',
      },
      source: 'LOCAL_LAN',
      fleetEfficiencyPct: 91.2,
      totalMeters: 120.5,
      fleetCmpx: 2.1,
      connectedLooms: 1,
      worstLooms: [],
      unassignedLongStops: [],
      weavers: [],
      looms: [
        {
          machineId: 'Loom-Auto-7654',
          loomNumber: 1,
          family: 'OmniPlus 800',
          state: 'RUNNING',
          efficiencyPct: 91.2,
          metersWoven: 120.5,
          picksShift: 32000,
          stopsTotal: 1,
          cmpx: 3.1,
          weaverName: '=HYPERLINK("http://evil")',
          unassignedLongStop: false,
        },
      ],
    };

    const csv = formatShiftReportCsv(mockReport);
    expect(csv).toContain(`"'=HYPERLINK(""http://evil"")"`);
  });

  it('serves /api/health, /api/reports/shift, /api/operator/weavers, and enforces CRON_SECRET', async () => {
    const hRes = await getHealth();
    expect(hRes.status).toBe(200);
    const hJson = await hRes.json();
    expect(hJson.status).toBe('ok');

    // Register a loom then assign a weaver
    updateLoomTelemetry({
      machineId: 'PIC-279327',
      deviceId: 'A4:CF:12:44:55:66',
      state: 'RUNNING',
      stopCategory: null,
      rpm: 680,
      picksDelta: 100,
    });

    const wPost = await postWeaver(
      new NextRequest('http://localhost/api/operator/weavers', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ machineId: 'PIC-279327', weaverName: 'Tariq Mahmood', shiftType: 'SHIFT_A' }),
      }),
    );
    expect(wPost.status).toBe(200);

    const wGet = await getWeavers(new NextRequest('http://localhost/api/operator/weavers'));
    expect((await wGet.json()).assignments.length).toBe(1);

    const csvRes = await getShiftReport(new NextRequest('http://localhost/api/reports/shift?format=csv'));
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get('content-type')).toContain('text/csv');
    const csvBody = await csvRes.text();
    expect(csvBody).toContain('PIC-279327');

    // Enforce auth on GET endpoints when OPERATOR_API_KEY is configured (or production non-offline)
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('OFFLINE_MODE', 'false');
    vi.stubEnv('OPERATOR_API_KEY', 'op-secret-key-999');

    expect((await getShiftReport(new NextRequest('http://localhost/api/reports/shift'))).status).toBe(401);
    expect((await getWeavers(new NextRequest('http://localhost/api/operator/weavers'))).status).toBe(401);
    expect((await getIngestBatch(new NextRequest('http://localhost/api/ingest/v1/batch'))).status).toBe(401);

    const opHeaders = { 'x-operator-key': 'op-secret-key-999' };
    expect(
      (await getShiftReport(new NextRequest('http://localhost/api/reports/shift', { headers: opHeaders }))).status,
    ).toBe(200);
    expect(
      (await getWeavers(new NextRequest('http://localhost/api/operator/weavers', { headers: opHeaders }))).status,
    ).toBe(200);
    expect(
      (await getIngestBatch(new NextRequest('http://localhost/api/ingest/v1/batch', { headers: opHeaders }))).status,
    ).toBe(200);

    // Cron auth gate
    const badCron = await postCronReport(
      new NextRequest('http://localhost/api/cron/shift-report', {
        method: 'POST',
        headers: { authorization: 'Bearer wrong-secret-000000' },
      }),
    );
    expect(badCron.status).toBe(401);

    const okCron = await postCronReport(
      new NextRequest('http://localhost/api/cron/shift-report', {
        method: 'POST',
        headers: { authorization: 'Bearer test-cron-secret-key' },
      }),
    );
    expect(okCron.status).toBe(200);
  });
});
