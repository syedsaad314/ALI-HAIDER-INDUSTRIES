import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import {
  assignWeaverToLoom,
  getWeaverState,
  upsertWeaver,
} from '@/lib/localStore';
import {
  authorizeOperatorRequest,
  checkOperatorRateLimit,
  readBoundedJsonBody,
} from '@/lib/operatorAuth';
import { getServiceSupabase } from '@/lib/supabase-admin';
import { logOperatorAudit, sanitizeApiError } from '@/lib/audit';

export const dynamic = 'force-dynamic';

const AssignWeaverSchema = z
  .object({
    machineId: z.string().trim().min(1).max(50),
    weaverName: z.string().trim().min(1).max(80),
    employeeCode: z.string().trim().regex(/^[A-Za-z0-9_-]{2,32}$/).optional(),
    shiftType: z.enum(['SHIFT_A', 'SHIFT_B']).default('SHIFT_A'),
  })
  .strict();

export async function GET(req?: NextRequest) {
  if (!checkOperatorRateLimit(req)) {
    return NextResponse.json(
      { success: false, error: 'Rate limit exceeded' },
      { status: 429, headers: { 'Retry-After': '60' } },
    );
  }

  const auth = await authorizeOperatorRequest(req);
  if (!auth.ok) {
    return NextResponse.json(
      { success: false, error: auth.error },
      { status: auth.status, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const local = getWeaverState();
  const supabase = getServiceSupabase();

  if (supabase) {
    try {
      const [weaversRes, assignRes] = await Promise.all([
        supabase.from('weavers').select('id, full_name, employee_code, shift_preference, active').eq('active', true),
        supabase.from('loom_weaver_assignments').select('machine_id, shift_type, assigned_at, weavers(id, full_name, employee_code)'),
      ]);
      if (!weaversRes.error && !assignRes.error) {
        return NextResponse.json(
          {
            success: true,
            source: 'CLOUD',
            weavers: weaversRes.data ?? [],
            assignments: assignRes.data ?? [],
          },
          { headers: { 'Cache-Control': 'no-store' } },
        );
      }
    } catch {
      // Fallback cleanly to localStore
    }
  }

  return NextResponse.json(
    {
      success: true,
      source: 'LOCAL_LAN',
      ...local,
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function POST(req: NextRequest) {
  if (!checkOperatorRateLimit(req)) {
    return NextResponse.json(
      { success: false, error: 'Rate limit exceeded' },
      { status: 429, headers: { 'Retry-After': '60' } },
    );
  }

  const auth = await authorizeOperatorRequest(req);
  if (!auth.ok) {
    return NextResponse.json({ success: false, error: auth.error }, { status: auth.status });
  }

  try {
    const parsedBody = await readBoundedJsonBody(req);
    if (!parsedBody.ok) {
      return NextResponse.json(
        { success: false, error: parsedBody.error },
        { status: parsedBody.status },
      );
    }

    const parsed = AssignWeaverSchema.safeParse(parsedBody.body);
    if (!parsed.success) {
      return NextResponse.json(
        { success: false, error: 'Validation failed', details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const { machineId, weaverName, employeeCode, shiftType } = parsed.data;
    const empCode =
      employeeCode || `WV-${weaverName.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 12) || 'OP'}`;

    const supabase = getServiceSupabase();
    if (supabase) {
      const { data: loomRow } = await supabase
        .from('looms')
        .select('machine_id')
        .eq('machine_id', machineId)
        .maybeSingle();

      if (!loomRow) {
        return NextResponse.json({ success: false, error: `Unknown machine ${machineId}` }, { status: 404 });
      }

      const { data: weaverRow, error: weaverErr } = await supabase
        .from('weavers')
        .upsert(
          { full_name: weaverName, employee_code: empCode, shift_preference: shiftType, active: true },
          { onConflict: 'employee_code' },
        )
        .select('id, full_name, employee_code')
        .single();

      if (weaverErr || !weaverRow) {
        return NextResponse.json({ success: false, error: 'Failed to save weaver record' }, { status: 502 });
      }

      const { data: assignRow, error: assignErr } = await supabase
        .from('loom_weaver_assignments')
        .upsert(
          { machine_id: machineId, weaver_id: weaverRow.id, shift_type: shiftType, active: true },
          { onConflict: 'machine_id,shift_type' },
        )
        .select('machine_id, weaver_id, shift_type, assigned_at')
        .single();

      if (assignErr) {
        return NextResponse.json({ success: false, error: 'Failed to assign weaver' }, { status: 502 });
      }

      await logOperatorAudit({
        req,
        actor: 'Shift Supervisor',
        action: 'ASSIGN_WEAVER',
        targetTable: 'loom_weaver_assignments',
        targetId: machineId,
        beforeState: null,
        afterState: { weaverName, employeeCode: empCode, shiftType },
      });

      return NextResponse.json({ success: true, weaver: weaverRow, assignment: assignRow });
    }

    const weaver = upsertWeaver({ fullName: weaverName, employeeCode: empCode, shiftPreference: shiftType });
    const assignment = assignWeaverToLoom({ machineId, weaverId: weaver.id, shiftType });
    if (!assignment) {
      return NextResponse.json({ success: false, error: `Unknown machine ${machineId}` }, { status: 404 });
    }

    await logOperatorAudit({
      req,
      actor: 'Shift Supervisor',
      action: 'ASSIGN_WEAVER',
      targetTable: 'loom_weaver_assignments',
      targetId: machineId,
      beforeState: null,
      afterState: { weaverName, employeeCode: empCode, shiftType },
    });

    return NextResponse.json({ success: true, weaver, assignment });
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeApiError(err, 'Failed to assign weaver') },
      { status: 500 },
    );
  }
}
