import { NextResponse } from 'next/server';
import { getLocalStoreSnapshot } from '@/lib/localStore';
import { getServiceSupabase } from '@/lib/supabase-admin';

export const dynamic = 'force-dynamic';

export async function GET() {
  const snapshot = getLocalStoreSnapshot();
  let dbStatus: 'connected' | 'degraded' | 'local_only' = 'local_only';

  const supabase = getServiceSupabase();
  if (supabase) {
    try {
      const { error } = await supabase.from('looms').select('machine_id', { count: 'exact', head: true });
      dbStatus = error ? 'degraded' : 'connected';
    } catch {
      dbStatus = 'degraded';
    }
  }

  return NextResponse.json(
    {
      status: 'ok',
      db: dbStatus,
      localDevices: snapshot.totalLooms,
      uptimeSec: Math.floor(process.uptime()),
      timestampUtc: new Date().toISOString(),
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
