// src/app/api/live/state/route.ts: Dual-Mode Telemetry State Endpoint
import { NextResponse } from 'next/server';
import { getLocalStoreSnapshot } from '@/lib/localStore';
import { getServiceSupabase } from '@/lib/supabase-admin';

export const dynamic = 'force-dynamic';

export async function GET() {
  const snapshot = getLocalStoreSnapshot();
  const supabase = getServiceSupabase();

  return NextResponse.json(
    {
      ...snapshot,
      transportMode: supabase && snapshot.totalLooms === 0 ? 'CLOUD' : snapshot.mode,
    },
    {
      headers: { 'Cache-Control': 'no-store' },
    },
  );
}
