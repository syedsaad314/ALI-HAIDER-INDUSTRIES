// Verified Shift A (08:00-20:00 PKT) & Shift B (20:00-08:00 PKT) report generator + safe CSV formula sanitization.
import { getLocalStoreSnapshot, getWeaverState } from './localStore';
import { getServiceSupabase } from './supabase-admin';

export interface ShiftWindowInfo {
  shiftType: 'SHIFT_A' | 'SHIFT_B';
  shiftLabel: string;
  startUtc: string;
  endUtc: string;
  generatedAtPkt: string;
}

export interface ShiftLoomSummary {
  machineId: string;
  loomNumber: number | null;
  family: string;
  state: string;
  efficiencyPct: number | null;
  metersWoven: number;
  picksShift: number;
  stopsTotal: number;
  cmpx: number;
  weaverName: string | null;
  unassignedLongStop: boolean;
}

export interface ShiftReportPayload {
  shift: ShiftWindowInfo;
  source: 'CLOUD' | 'LOCAL_LAN';
  fleetEfficiencyPct: number | null;
  totalMeters: number;
  fleetCmpx: number;
  connectedLooms: number;
  worstLooms: ShiftLoomSummary[];
  unassignedLongStops: Array<{ machineId: string; stopCategory: string | null; minutesStopped: number }>;
  weavers: Array<{ weaverName: string; loomsCount: number; totalMeters: number; avgEfficiencyPct: number | null }>;
  looms: ShiftLoomSummary[];
}

export function getShiftWindow(now = new Date(), overrideShift?: 'SHIFT_A' | 'SHIFT_B'): ShiftWindowInfo {
  const pktMs = now.getTime() + 5 * 3600 * 1000;
  const pkt = new Date(pktMs);
  const hour = pkt.getUTCHours();

  const shiftType: 'SHIFT_A' | 'SHIFT_B' =
    overrideShift ?? (hour >= 8 && hour < 20 ? 'SHIFT_A' : 'SHIFT_B');
  const todayMidnightUtc = Date.UTC(pkt.getUTCFullYear(), pkt.getUTCMonth(), pkt.getUTCDate());

  let startMs: number;
  if (shiftType === 'SHIFT_A') {
    startMs = todayMidnightUtc + 3 * 3600 * 1000;
  } else if (hour >= 20) {
    startMs = todayMidnightUtc + 15 * 3600 * 1000;
  } else {
    startMs = todayMidnightUtc - 9 * 3600 * 1000;
  }

  return {
    shiftType,
    shiftLabel: shiftType === 'SHIFT_A' ? 'Shift A (08:00-20:00 PKT)' : 'Shift B (20:00-08:00 PKT)',
    startUtc: new Date(startMs).toISOString(),
    endUtc: new Date(startMs + 12 * 3600 * 1000).toISOString(),
    generatedAtPkt: new Intl.DateTimeFormat('en-PK', {
      timeZone: 'Asia/Karachi',
      dateStyle: 'medium',
      timeStyle: 'medium',
    }).format(now),
  };
}

/**
 * Prevents CSV / Spreadsheet formula injection (OWASP).
 * Prefixes any value starting with =, +, -, @, tab, or CR (even after leading spaces) with a single quote.
 */
export function sanitizeCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const trimmedStart = raw.replace(/^\s+/, '');
  const needsQuoteEscape = /^[=+\-@\t\r]/.test(raw) || /^[=+\-@\t\r]/.test(trimmedStart);
  const neutralized = needsQuoteEscape ? `'${raw}` : raw;
  if (/[",\n\r]/.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

export function formatShiftReportCsv(report: ShiftReportPayload): string {
  const header = [
    'Shift',
    'Machine ID',
    'Loom #',
    'Model',
    'State',
    'Efficiency %',
    'Meters Woven',
    'Picks',
    'Total Stops',
    'CMPX',
    'Weaver',
    'Unassigned >5m Stop',
  ]
    .map(sanitizeCsvCell)
    .join(',');

  const rows = report.looms.map((l) =>
    [
      report.shift.shiftLabel,
      l.machineId,
      l.loomNumber ?? '',
      l.family,
      l.state,
      l.efficiencyPct ?? 'N/A',
      l.metersWoven,
      l.picksShift,
      l.stopsTotal,
      l.cmpx,
      l.weaverName ?? 'Unassigned',
      l.unassignedLongStop ? 'YES' : 'NO',
    ]
      .map(sanitizeCsvCell)
      .join(','),
  );

  const summary = [
    sanitizeCsvCell('FLEET SUMMARY'),
    sanitizeCsvCell(`${report.connectedLooms} Looms`),
    '',
    '',
    '',
    sanitizeCsvCell(report.fleetEfficiencyPct ?? 'N/A'),
    sanitizeCsvCell(report.totalMeters),
    '',
    '',
    sanitizeCsvCell(report.fleetCmpx),
    '',
    sanitizeCsvCell(`${report.unassignedLongStops.length} Unassigned`),
  ].join(',');

  return [header, ...rows, summary].join('\n');
}

export function renderShiftReportHtml(report: ShiftReportPayload): string {
  const esc = (s: unknown) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const rowsHtml =
    report.looms.length === 0
      ? '<tr><td colspan="8" style="text-align:center;padding:16px;color:#64748b;">No looms connected in shift window.</td></tr>'
      : report.looms
          .map(
            (l) => `
      <tr>
        <td>${esc(l.machineId)}</td>
        <td>${esc(l.loomNumber ?? '-')}</td>
        <td>${esc(l.family)}</td>
        <td>${esc(l.state)}</td>
        <td>${l.efficiencyPct !== null ? `${esc(l.efficiencyPct)}%` : '-'}</td>
        <td>${esc(l.metersWoven)} m</td>
        <td>${esc(l.cmpx)}</td>
        <td>${esc(l.weaverName ?? 'Unassigned')}</td>
      </tr>`,
          )
          .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>WeaveSync Shift Report — ${esc(report.shift.shiftLabel)}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; color: #0f172a; margin: 24px; }
  h1 { margin: 0 0 4px; font-size: 20px; }
  p { margin: 0 0 16px; color: #475569; font-size: 13px; }
  .kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-bottom: 18px; }
  .card { border: 1px solid #cbd5e1; border-radius: 8px; padding: 10px 12px; }
  .label { font-size: 11px; color: #64748b; text-transform: uppercase; }
  .val { font-size: 18px; font-weight: 700; margin-top: 2px; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { border-bottom: 1px solid #e2e8f0; padding: 8px; text-align: left; }
  th { background: #f8fafc; font-weight: 600; }
  @media print { body { margin: 0; } }
</style>
</head>
<body>
  <h1>Ali Haider Industries — WeaveSync SCADA Shift Report</h1>
  <p>${esc(report.shift.shiftLabel)} • Generated ${esc(report.shift.generatedAtPkt)} PKT • Mode: ${esc(report.source)}</p>
  <div class="kpis">
    <div class="card"><div class="label">Fleet Efficiency</div><div class="val">${report.fleetEfficiencyPct !== null ? `${esc(report.fleetEfficiencyPct)}%` : '—'}</div></div>
    <div class="card"><div class="label">Total Meters</div><div class="val">${esc(report.totalMeters)} m</div></div>
    <div class="card"><div class="label">Stops / 100k Picks</div><div class="val">${esc(report.fleetCmpx)}</div></div>
    <div class="card"><div class="label">Unassigned &gt;5m Stops</div><div class="val">${esc(report.unassignedLongStops.length)}</div></div>
  </div>
  <table>
    <thead><tr><th>Machine ID</th><th>Loom #</th><th>Model</th><th>State</th><th>Efficiency</th><th>Meters</th><th>CMPX</th><th>Weaver</th></tr></thead>
    <tbody>${rowsHtml}</tbody>
  </table>
</body>
</html>`;
}

export async function generateShiftReport(overrideShift?: 'SHIFT_A' | 'SHIFT_B'): Promise<ShiftReportPayload> {
  const now = new Date();
  const shift = getShiftWindow(now, overrideShift);
  const localSnap = getLocalStoreSnapshot();
  const weaverState = getWeaverState();
  const assignmentByMachine = new Map<string, string>();
  for (const a of weaverState.assignments) {
    if (a.shiftType === shift.shiftType) {
      assignmentByMachine.set(a.machineId, a.weaverName);
    }
  }

  let source: 'CLOUD' | 'LOCAL_LAN' = 'LOCAL_LAN';
  const supabase = getServiceSupabase();

  let loomSummaries: ShiftLoomSummary[] = [];
  const unassignedLongStops: ShiftReportPayload['unassignedLongStops'] = [];
  let sumRunMs = 0;
  let sumObservedMs = 0;
  let sumPicks = 0;
  let sumStops = 0;
  let totalMeters = 0;

  if (supabase) {
    try {
      const [loomsRes, countersRes, assignmentsRes] = await Promise.all([
        supabase.from('looms').select('*, loom_live_state(*)'),
        supabase
          .from('loom_minute_counters')
          .select('machine_id, picks_delta, run_ms, stop_ms, stops_warp, stops_filling, stops_selvedge, stops_other')
          .gte('window_start', shift.startUtc),
        supabase
          .from('loom_weaver_assignments')
          .select('machine_id, weavers(full_name)')
          .eq('shift_type', shift.shiftType),
      ]);

      if (!loomsRes.error && Array.isArray(loomsRes.data)) {
        source = 'CLOUD';
        if (!assignmentsRes.error && Array.isArray(assignmentsRes.data)) {
          for (const row of assignmentsRes.data as Array<{ machine_id: string; weavers?: { full_name?: string } | null }>) {
            if (row.weavers?.full_name) {
              assignmentByMachine.set(row.machine_id, row.weavers.full_name);
            }
          }
        }

        const counterMap = new Map<
          string,
          { runMs: number; stopMs: number; picks: number; stops: number }
        >();
        for (const c of (countersRes.data || []) as Array<Record<string, unknown>>) {
          const mId = String(c.machine_id || '');
          const prev = counterMap.get(mId) || { runMs: 0, stopMs: 0, picks: 0, stops: 0 };
          prev.runMs += Number(c.run_ms || 0);
          prev.stopMs += Number(c.stop_ms || 0);
          prev.picks += Number(c.picks_delta || 0);
          prev.stops +=
            Number(c.stops_warp || 0) +
            Number(c.stops_filling || 0) +
            Number(c.stops_selvedge || 0) +
            Number(c.stops_other || 0);
          counterMap.set(mId, prev);
        }

        for (const row of loomsRes.data as Array<Record<string, unknown>>) {
          const machineId = String(row.machine_id);
          const rawLive = row.loom_live_state;
          const live = (Array.isArray(rawLive) ? rawLive[0] : rawLive) as Record<string, unknown> | undefined;
          const c = counterMap.get(machineId) || { runMs: 0, stopMs: 0, picks: 0, stops: 0 };
          const obs = c.runMs + c.stopMs;
          const eff = obs > 0 ? Number(((c.runMs / obs) * 100).toFixed(1)) : null;
          const weft = Number(row.weft_density_picks_per_cm || 27.2);
          const picksShift = c.picks || Number(live?.total_picks || 0);
          const meters = Number((live?.meters_woven ?? picksShift / (weft * 100)).toString()) || 0;
          const cmpx = picksShift > 0 ? Number(((c.stops / picksShift) * 100000).toFixed(2)) : 0;

          const state = String(live?.state || row.status || 'OFFLINE');
          const sinceMs = live?.since ? Date.parse(String(live.since)) : Number.NaN;
          const minsStopped =
            state === 'STOPPED' && !Number.isNaN(sinceMs)
              ? Math.max(0, Math.round((now.getTime() - sinceMs) / 60000))
              : 0;
          const unassigned = state === 'STOPPED' && minsStopped > 5 && !live?.operator_reason;
          if (unassigned) {
            unassignedLongStops.push({
              machineId,
              stopCategory: (live?.stop_category as string | null) ?? null,
              minutesStopped: minsStopped,
            });
          }

          sumRunMs += c.runMs;
          sumObservedMs += obs;
          sumPicks += picksShift;
          sumStops += c.stops;
          totalMeters += meters;

          loomSummaries.push({
            machineId,
            loomNumber: typeof row.loom_number === 'number' ? row.loom_number : null,
            family: String(row.family || 'Unassigned Model'),
            state,
            efficiencyPct: eff,
            metersWoven: Number(meters.toFixed(1)),
            picksShift,
            stopsTotal: c.stops,
            cmpx,
            weaverName: assignmentByMachine.get(machineId) ?? null,
            unassignedLongStop: unassigned,
          });
        }
      }
    } catch {
      // Fallback to localStore below if Supabase query fails or times out
    }
  }

  if (source === 'LOCAL_LAN') {
    for (const l of localSnap.looms) {
      const runMs = l.liveState.run_ms_shift ?? 0;
      const stopMs = l.liveState.stop_ms_shift ?? 0;
      const obs = runMs + stopMs;
      const eff = obs > 0 ? Number(((runMs / obs) * 100).toFixed(1)) : null;
      const stopsObj = l.liveState.stops_shift ?? { WARP: 0, FILLING: 0, SELVEDGE: 0, OTHER: 0 };
      const stopsTotal = stopsObj.WARP + stopsObj.FILLING + stopsObj.SELVEDGE + stopsObj.OTHER;
      const picksShift = l.liveState.picks_delta_shift ?? l.liveState.total_picks ?? 0;
      const cmpx = picksShift > 0 ? Number(((stopsTotal / picksShift) * 100000).toFixed(2)) : 0;

      const sinceMs = Date.parse(l.liveState.since);
      const minsStopped =
        l.liveState.state === 'STOPPED' && !Number.isNaN(sinceMs)
          ? Math.max(0, Math.round((now.getTime() - sinceMs) / 60000))
          : 0;
      const unassigned = l.liveState.state === 'STOPPED' && minsStopped > 5 && !l.liveState.operator_reason;
      if (unassigned) {
        unassignedLongStops.push({
          machineId: l.machine_id,
          stopCategory: l.liveState.stop_category,
          minutesStopped: minsStopped,
        });
      }

      sumRunMs += runMs;
      sumObservedMs += obs;
      sumPicks += picksShift;
      sumStops += stopsTotal;
      totalMeters += l.liveState.meters_woven || 0;

      loomSummaries.push({
        machineId: l.machine_id,
        loomNumber: l.loom_number,
        family: l.family,
        state: l.liveState.state,
        efficiencyPct: eff,
        metersWoven: Number((l.liveState.meters_woven || 0).toFixed(1)),
        picksShift,
        stopsTotal,
        cmpx,
        weaverName: assignmentByMachine.get(l.machine_id) ?? null,
        unassignedLongStop: unassigned,
      });
    }
  }

  loomSummaries = loomSummaries.sort((a, b) => (a.loomNumber ?? 999) - (b.loomNumber ?? 999));
  const worstLooms = [...loomSummaries]
    .sort((a, b) => (a.efficiencyPct ?? 999) - (b.efficiencyPct ?? 999))
    .slice(0, 5);

  const weaverMap = new Map<string, { looms: number; meters: number; effSum: number; effCount: number }>();
  for (const l of loomSummaries) {
    const key = l.weaverName || 'Unassigned';
    const cur = weaverMap.get(key) || { looms: 0, meters: 0, effSum: 0, effCount: 0 };
    cur.looms += 1;
    cur.meters += l.metersWoven;
    if (l.efficiencyPct !== null) {
      cur.effSum += l.efficiencyPct;
      cur.effCount += 1;
    }
    weaverMap.set(key, cur);
  }

  const weavers = Array.from(weaverMap.entries()).map(([weaverName, w]) => ({
    weaverName,
    loomsCount: w.looms,
    totalMeters: Number(w.meters.toFixed(1)),
    avgEfficiencyPct: w.effCount > 0 ? Number((w.effSum / w.effCount).toFixed(1)) : null,
  }));

  return {
    shift,
    source,
    fleetEfficiencyPct: sumObservedMs > 0 ? Number(((sumRunMs / sumObservedMs) * 100).toFixed(1)) : null,
    totalMeters: Number(totalMeters.toFixed(1)),
    fleetCmpx: sumPicks > 0 ? Number(((sumStops / sumPicks) * 100000).toFixed(2)) : 0,
    connectedLooms: loomSummaries.length,
    worstLooms,
    unassignedLongStops,
    weavers,
    looms: loomSummaries,
  };
}
