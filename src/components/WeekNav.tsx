import Link from "next/link";
import { weekRangeFor } from "@/lib/weekRange";

function shiftWeek(weekStart: string, weeks: number): string {
  const date = new Date(`${weekStart}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + weeks * 7);
  return date.toISOString().slice(0, 10);
}

const linkClass = "rounded-md border border-slate-300 bg-white px-2.5 py-1 text-slate-700 hover:bg-slate-50";

export function WeekNav({
  basePath,
  weekStart,
  clientId,
}: {
  basePath: string;
  weekStart: string;
  clientId?: string;
}) {
  const href = (week: string) => `${basePath}?week=${week}${clientId ? `&clientId=${clientId}` : ""}`;
  const thisWeek = weekRangeFor().weekStart;

  return (
    <nav aria-label="Week" className="mt-3 flex flex-wrap items-center gap-2 text-sm">
      <Link href={href(shiftWeek(weekStart, -1))} className={linkClass}>
        ← Previous week
      </Link>
      {weekStart !== thisWeek && (
        <Link href={href(thisWeek)} className={linkClass}>
          This week
        </Link>
      )}
      <Link href={href(shiftWeek(weekStart, 1))} className={linkClass}>
        Next week →
      </Link>
    </nav>
  );
}
