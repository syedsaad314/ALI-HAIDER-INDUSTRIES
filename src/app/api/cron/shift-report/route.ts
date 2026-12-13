import { NextRequest, NextResponse } from 'next/server';
import { parseBearer, safeEqual } from '@/lib/ingest';
import { generateShiftReport } from '@/lib/shiftReport';

export const dynamic = 'force-dynamic';

let cronLock = false;

async function handleCron(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  const token = parseBearer(req.headers.get('authorization'));
  if (!cronSecret || !safeEqual(token, cronSecret)) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }

  if (cronLock) {
    return NextResponse.json({ success: false, error: 'Shift report job already running' }, { status: 409 });
  }

  cronLock = true;
  try {
    const report = await generateShiftReport();
    return NextResponse.json(
      {
        success: true,
        generatedAt: new Date().toISOString(),
        report,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } finally {
    cronLock = false;
  }
}

export async function GET(req: NextRequest) {
  return handleCron(req);
}

export async function POST(req: NextRequest) {
  return handleCron(req);
}
