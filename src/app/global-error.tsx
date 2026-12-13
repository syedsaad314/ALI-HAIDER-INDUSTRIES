'use client';

import React from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';

export default function GlobalError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-[#e8ebf0] text-slate-900 flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white rounded-2xl border border-slate-200 p-6 text-center shadow-sm">
          <div className="mx-auto mb-3 h-12 w-12 rounded-full bg-red-100 text-red-600 flex items-center justify-center">
            <AlertTriangle size={22} />
          </div>
          <h1 className="text-lg font-bold text-slate-900">SCADA Interface Error</h1>
          <p className="text-xs text-slate-600 mt-1.5 leading-relaxed">
            An unexpected rendering error occurred. Hardware telemetry ingestion continues safely in the background.
          </p>
          <button
            type="button"
            onClick={reset}
            className="mt-5 inline-flex items-center justify-center gap-1.5 px-4 py-2.5 min-h-[44px] rounded-lg bg-slate-900 text-white text-xs font-semibold hover:bg-slate-800 cursor-pointer"
          >
            <RotateCcw size={14} />
            Reload SCADA View
          </button>
        </div>
      </body>
    </html>
  );
}
