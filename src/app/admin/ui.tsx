// Small shared server-rendered pieces for the admin console.
import Link from "next/link";
import type { Dict } from "@/lib/i18n/dict";

export function Msg({ text, ok }: { text?: string; ok: boolean }) {
  if (!text) return null;
  return (
    <p role="status" data-testid="admin-msg" className={`rounded-lg border px-3 py-2 text-sm ${ok ? "border-[var(--line-green)]" : "border-destructive text-destructive"}`}>
      {text}
    </p>
  );
}

export const inputCls = "h-10 w-full rounded-lg border border-border bg-background px-3 text-sm";
export const areaCls = "w-full rounded-lg border border-border bg-background px-3 py-2 text-sm";
export const btnCls = "inline-flex h-10 items-center justify-center rounded-lg px-4 text-sm font-bold";

/** Message text for a result code from any console action. */
export function msgText(A: Dict["admin"], m: string | undefined): string | undefined {
  return m ? (A.msg[m] ?? A.console.msgs[m] ?? m) : undefined;
}

export function Stat({ label, value, href, testId }: { label: string; value: number; href?: string; testId?: string }) {
  const body = (
    <>
      <span className="block font-heading text-3xl font-extrabold tabular-nums">{value.toLocaleString()}</span>
      <span className="text-sm text-muted-foreground">{label}</span>
    </>
  );
  return (
    <li>
      {href ? (
        <Link href={href} className="tile block p-3 hover:opacity-90" data-testid={testId}>
          {body}
        </Link>
      ) : (
        <div className="tile p-3" data-testid={testId}>
          {body}
        </div>
      )}
    </li>
  );
}

const HEALTH_COLOR: Record<string, string> = {
  ok: "var(--line-green)",
  stale: "var(--line-orange)",
  failed: "var(--destructive)",
  never: "var(--line-grey)",
};

export function HealthBadge({ health, label }: { health: string; label: string }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-xs font-bold" data-testid="source-health" data-health={health}>
      <span className="size-2.5 rounded-full" style={{ background: HEALTH_COLOR[health] }} aria-hidden />
      {label}
    </span>
  );
}

type Job = { id: string; source_id: string | null; job_type: string; status: string; triggered_by: string; created_at: Date; stats: Record<string, unknown>; error: string | null };

export function JobsTable({ jobs, C, locale }: { jobs: Job[]; C: Dict["admin"]["console"]; locale: string }) {
  if (!jobs.length) return <p className="text-sm text-muted-foreground">—</p>;
  const when = (d: Date) => d.toLocaleString(locale === "fr" ? "fr-CA" : "en-CA", { timeZone: "America/Toronto", dateStyle: "short", timeStyle: "short" });
  const result = (j: Job) => {
    if (j.error) return j.error.slice(0, 160);
    const s = j.stats as { written?: number; records?: number; fulfilled_by?: number };
    if (s.fulfilled_by) return `→ #${s.fulfilled_by}`;
    return s.records !== undefined ? `${s.written ?? 0} / ${s.records}` : "";
  };
  return (
    <div className="overflow-x-auto rounded-xl border border-border">
      <table className="w-full text-left text-sm" data-testid="jobs-table">
        <thead className="bg-muted text-xs uppercase">
          <tr>
            <th className="px-3 py-2">#</th>
            <th className="px-3 py-2">{C.job.source}</th>
            <th className="px-3 py-2">{C.job.type}</th>
            <th className="px-3 py-2">{C.job.status}</th>
            <th className="px-3 py-2">{C.job.by}</th>
            <th className="px-3 py-2">{C.job.when}</th>
            <th className="px-3 py-2">{C.job.result}</th>
          </tr>
        </thead>
        <tbody>
          {jobs.map((j) => (
            <tr key={j.id} className="border-t border-border align-top">
              <td className="px-3 py-2 tabular-nums">{j.id}</td>
              <td className="px-3 py-2">{j.source_id ?? "—"}</td>
              <td className="px-3 py-2">{j.job_type}</td>
              <td className={`px-3 py-2 font-bold ${j.status === "failed" ? "text-destructive" : ""}`}>{C.jobStatus[j.status] ?? j.status}</td>
              <td className="px-3 py-2">{j.triggered_by}</td>
              <td className="px-3 py-2 whitespace-nowrap">{when(j.created_at)}</td>
              <td className="px-3 py-2 font-mono text-xs">{result(j)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
