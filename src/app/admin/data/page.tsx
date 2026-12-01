import { linkCandidates, listJobs, sourceHealth, STALE_DAYS } from "@/lib/server/admin-console";
import { requireAdmin } from "@/lib/server/admin-auth";
import { getSql } from "@/lib/server/db";
import { getDict, getLocale } from "@/lib/server/locale";
import { decideLinkAction, requestIngestionAction } from "../actions";
import { btnCls, HealthBadge, JobsTable, Msg, msgText } from "../ui";

export default async function AdminData({ searchParams }: PageProps<"/admin/data">) {
  await requireAdmin();
  const [t, locale] = await Promise.all([getDict(), getLocale()]);
  const A = t.admin;
  const C = A.console;
  const sql = getSql();
  if (!sql) return <p>{A.noDb}</p>;
  const m = typeof (await searchParams).msg === "string" ? String((await searchParams).msg) : undefined;
  const [sources, jobs, links] = await Promise.all([sourceHealth(sql), listJobs(sql, 50), linkCandidates(sql)]);
  const failed = jobs.filter((j) => j.status === "failed");
  const fmt = (x: Date | null) => (x ? x.toLocaleDateString(locale === "fr" ? "fr-CA" : "en-CA", { timeZone: "America/Toronto" }) : "—");

  return (
    <div className="space-y-8">
      <h1 className="text-3xl font-extrabold">{C.data.title}</h1>
      <Msg ok={m === "ok"} text={msgText(A, m)} />

      <section className="space-y-2">
        <p className="text-sm text-muted-foreground">{C.data.refreshHelp}</p>
        <ul className="space-y-2" data-testid="source-list">
          {sources.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border p-3 text-sm" data-testid="source-row">
              <div>
                <strong className="block">
                  {s.name} <span className="font-mono text-xs text-muted-foreground">{s.id}</span>
                </strong>
                <span className="text-muted-foreground">
                  {C.records(s.records)} · {C.lastRetrieved}: {fmt(s.lastRetrieved)}
                  {s.outdated > 0 && ` · ${C.data.outdated(s.outdated, STALE_DAYS)}`}
                </span>
                {s.lastJob?.error && <span className="block text-destructive">{s.lastJob.error.slice(0, 200)}</span>}
              </div>
              <div className="flex items-center gap-2">
                <HealthBadge health={s.health} label={C.health[s.health]} />
                {s.queued ? (
                  <span className="text-xs font-bold" data-testid="source-queued">
                    {C.data.queued}
                  </span>
                ) : (
                  <form action={requestIngestionAction} className="flex gap-1">
                    <input type="hidden" name="source" value={s.id} />
                    <button name="kind" value="incremental" className={`${btnCls} border border-border`} disabled={!s.enabled} data-testid="source-refresh">
                      {C.data.refresh}
                    </button>
                    <button name="kind" value="full" className={`${btnCls} border border-border`} disabled={!s.enabled}>
                      {C.data.full}
                    </button>
                  </form>
                )}
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section className="space-y-2">
        <h2 className="font-bold">{C.data.errors}</h2>
        {failed.length === 0 ? <p className="text-sm text-muted-foreground">{C.data.noErrors}</p> : <JobsTable jobs={failed} C={C} locale={locale} />}
      </section>

      <section className="space-y-2" id="duplicates">
        <h2 className="font-bold">{C.data.duplicates}</h2>
        <p className="text-sm text-muted-foreground">{C.data.duplicatesHelp}</p>
        {links.missing ? (
          <p className="text-sm text-destructive">{C.migrationNeeded}</p>
        ) : links.value.length === 0 ? (
          <p className="text-sm text-muted-foreground">{A.noRows}</p>
        ) : (
          <ul className="space-y-2" data-testid="duplicate-list">
            {links.value.map((l) => (
              <li key={l.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border p-3 text-sm">
                <div>
                  <span className="font-bold">{l.a_name}</span> <span className="font-mono text-xs text-muted-foreground">{l.a_ext}</span>
                  <span className="mx-2">↔</span>
                  <span className="font-bold">{l.b_name}</span> <span className="font-mono text-xs text-muted-foreground">{l.b_ext}</span>
                  <span className="block text-xs text-muted-foreground">
                    {l.method}
                    {l.distance_m !== null && ` · ${C.data.distance(l.distance_m)}`} · {l.a_type} / {l.b_type}
                  </span>
                </div>
                <form action={decideLinkAction} className="flex gap-1">
                  <input type="hidden" name="id" value={l.id} />
                  <button name="decision" value="confirmed" className={`${btnCls} border border-border`}>
                    {C.data.confirm}
                  </button>
                  <button name="decision" value="rejected" className={`${btnCls} border border-border`}>
                    {C.data.reject}
                  </button>
                </form>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="space-y-2">
        <h2 className="font-bold">{C.data.jobs}</h2>
        <JobsTable jobs={jobs} C={C} locale={locale} />
      </section>
    </div>
  );
}
