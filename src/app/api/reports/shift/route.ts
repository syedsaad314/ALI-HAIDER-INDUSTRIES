import { NextRequest, NextResponse } from 'next/server';
import {
  formatShiftReportCsv,
  generateShiftReport,
  renderShiftReportHtml,
} from '@/lib/shiftReport';
import { authorizeOperatorRequest, checkOperatorRateLimit } from '@/lib/operatorAuth';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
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

  const format = (req.nextUrl.searchParams.get('format') || 'json').toLowerCase();
  const rawShift = req.nextUrl.searchParams.get('shift')?.toUpperCase();
  const overrideShift = rawShift === 'SHIFT_A' || rawShift === 'SHIFT_B' ? rawShift : undefined;

  const report = await generateShiftReport(overrideShift);

  if (format === 'csv') {
    const csv = formatShiftReportCsv(report);
    const filename = `weavesync-${report.shift.shiftType.toLowerCase()}-${new Date().toISOString().slice(0, 10)}.csv`;
    return new NextResponse(csv, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  if (format === 'html') {
    const html = renderShiftReportHtml(report);
    return new NextResponse(html, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }

  return NextResponse.json(
    { success: true, report },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
