import 'server-only';
import type { NextRequest } from 'next/server';
import { getServiceSupabase } from '@/lib/supabase-admin';
import { recordAuditEntry } from '@/lib/localStore';
import { getOperatorClientIp } from '@/lib/operatorAuth';

export async function logOperatorAudit(params: {
  req: NextRequest;
  actor: string;
  action: string;
  targetTable: string;
  targetId: string;
  beforeState: Record<string, unknown> | null;
  afterState: Record<string, unknown> | null;
}): Promise<void> {
  const ipAddress = getOperatorClientIp(params.req);
  recordAuditEntry({
    actor: params.actor,
    action: params.action,
    targetTable: params.targetTable,
    targetId: params.targetId,
    ipAddress,
    beforeState: params.beforeState,
    afterState: params.afterState,
  });

  const supabase = getServiceSupabase();
  if (!supabase) return;

  try {
    const { error } = await supabase.from('audit_logs').insert({
      actor: params.actor,
      action: params.action,
      target_table: params.targetTable,
      target_id: params.targetId,
      ip_address: ipAddress,
      before_state: params.beforeState,
      after_state: params.afterState,
    });
    if (error) {
      console.error('[audit] Failed to persist audit log:', error.code, error.message);
    }
  } catch (err: unknown) {
    console.error('[audit] Unexpected audit persistence failure:', err instanceof Error ? err.message : String(err));
  }
}

export function sanitizeApiError(err: unknown, fallbackMessage: string): string {
  if (process.env.NODE_ENV === 'production') {
    return fallbackMessage;
  }
  return err instanceof Error ? err.message : fallbackMessage;
}
