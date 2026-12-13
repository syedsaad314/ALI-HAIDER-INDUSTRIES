import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { configureLoom, getLocalStoreSnapshot, hasLoomNumberConflict } from '@/lib/localStore';
import {
  authorizeOperatorRequest,
  checkOperatorRateLimit,
  readBoundedJsonBody,
} from '@/lib/operatorAuth';
import { getServiceSupabase } from '@/lib/supabase-admin';
import { logOperatorAudit, sanitizeApiError } from '@/lib/audit';

const ConfigureLoomSchema = z
  .object({
    machineId: z.string().trim().min(1).max(50),
    newMachineId: z.string().trim().regex(/^[A-Za-z0-9:_-]{2,50}$/).optional(),
    loomNumber: z.number().int().positive().max(9999).optional(),
    family: z.string().trim().min(1).max(50).optional(),
    articleName: z.string().trim().min(1).max(100).optional(),
    setRpm: z.number().positive().max(2000).optional(),
    weftDensity: z.number().positive().max(200).optional(),
  })
  .strict();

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

    const result = ConfigureLoomSchema.safeParse(parsedBody.body);
    if (!result.success) {
      return NextResponse.json(
        { success: false, error: 'Validation failed', details: result.error.flatten() },
        { status: 400 },
      );
    }

    const { machineId, newMachineId, loomNumber, family, articleName, setRpm, weftDensity } = result.data;
    const beforeLocal = getLocalStoreSnapshot().looms.find((l) => l.machine_id === machineId) || null;

    const supabase = getServiceSupabase();
    if (supabase) {
      const { data: beforeDb } = await supabase
        .from('looms')
        .select('machine_id, loom_number, family, article_name, set_rpm, weft_density_picks_per_cm')
        .eq('machine_id', machineId)
        .maybeSingle();

      const updates: Record<string, string | number> = {};
      if (newMachineId && newMachineId !== machineId) updates.machine_id = newMachineId;
      if (loomNumber !== undefined) updates.loom_number = loomNumber;
      if (family) updates.family = family;
      if (articleName) updates.article_name = articleName;
      if (setRpm) updates.set_rpm = setRpm;
      if (weftDensity) updates.weft_density_picks_per_cm = weftDensity;

      const { data: updatedRow, error: dbErr } =
        Object.keys(updates).length > 0
          ? await supabase
              .from('looms')
              .update(updates)
              .eq('machine_id', machineId)
              .select('machine_id, loom_number, family, article_name, set_rpm, weft_density_picks_per_cm')
              .maybeSingle()
          : { data: beforeDb, error: null };

      if (dbErr) {
        if (dbErr.code === '23505') {
          return NextResponse.json(
            { success: false, error: `Loom number or serial conflicts with another machine` },
            { status: 409 },
          );
        }
        return NextResponse.json(
          { success: false, error: 'Failed to configure loom in database' },
          { status: 502 },
        );
      }
      if (!updatedRow) {
        return NextResponse.json(
          { success: false, error: `Unknown machine ${machineId}` },
          { status: 404 },
        );
      }

      // Keep localStore aligned if device also reported on LAN
      if (beforeLocal) {
        try {
          configureLoom({ machineId, newMachineId, loomNumber, family, articleName, setRpm, weftDensity });
        } catch {
          // Ignore local mirror conflict if DB succeeded
        }
      }

      await logOperatorAudit({
        req,
        actor: 'Floor Supervisor',
        action: 'CONFIGURE_LOOM',
        targetTable: 'looms',
        targetId: updatedRow.machine_id,
        beforeState: (beforeDb as Record<string, unknown> | null) ?? null,
        afterState: updatedRow as unknown as Record<string, unknown>,
      });

      return NextResponse.json({
        success: true,
        loom: updatedRow,
      });
    }

    if (loomNumber !== undefined && hasLoomNumberConflict(machineId, loomNumber)) {
      return NextResponse.json(
        { success: false, error: `Loom number ${loomNumber} is already assigned to another machine` },
        { status: 409 },
      );
    }

    const updatedLocal = configureLoom({
      machineId,
      newMachineId,
      loomNumber,
      family,
      articleName,
      setRpm,
      weftDensity,
    });

    if (!updatedLocal) {
      return NextResponse.json(
        { success: false, error: `Unknown machine ${machineId}` },
        { status: 404 },
      );
    }

    await logOperatorAudit({
      req,
      actor: 'Floor Supervisor',
      action: 'CONFIGURE_LOOM',
      targetTable: 'looms',
      targetId: updatedLocal.machine_id,
      beforeState: beforeLocal
        ? {
            machine_id: beforeLocal.machine_id,
            loom_number: beforeLocal.loom_number,
            family: beforeLocal.family,
            article_name: beforeLocal.article_name,
            set_rpm: beforeLocal.set_rpm,
            weft_density_picks_per_cm: beforeLocal.weft_density_picks_per_cm,
          }
        : null,
      afterState: {
        machine_id: updatedLocal.machine_id,
        loom_number: updatedLocal.loom_number,
        family: updatedLocal.family,
        article_name: updatedLocal.article_name,
        set_rpm: updatedLocal.set_rpm,
        weft_density_picks_per_cm: updatedLocal.weft_density_picks_per_cm,
      },
    });

    return NextResponse.json({
      success: true,
      loom: updatedLocal,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeApiError(err, 'Failed to configure loom') },
      { status: 500 },
    );
  }
}
