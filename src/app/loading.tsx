import { Skeleton } from "@/components/ui/skeleton";

export default function Loading() {
  return (
    <div className="p-3 sm:p-5 space-y-4 bg-[#e8ebf0] min-h-[calc(100dvh-56px)]" aria-busy="true" aria-label="Loading SCADA view">
      <div className="flex items-center gap-3">
        <Skeleton className="h-10 w-10 rounded-xl bg-slate-300/70" />
        <div className="space-y-1.5">
          <Skeleton className="h-5 w-48 bg-slate-300/70" />
          <Skeleton className="h-3.5 w-64 bg-slate-300/60" />
        </div>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {[1, 2, 3, 4].map((i) => (
          <Skeleton key={i} className="h-24 rounded-xl bg-white/80 border border-slate-200" />
        ))}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        {[1, 2, 3, 4].map((i) => (
          <Skeleton key={i} className="h-44 rounded-xl bg-white/80 border border-slate-200" />
        ))}
      </div>
    </div>
  );
}
