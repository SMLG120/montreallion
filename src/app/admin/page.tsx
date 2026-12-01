import Link from "next/link";
import { dateKey } from "@/lib/game/daily";
import type { CategoryId } from "@/lib/game/types";
import { CATEGORY_LABELS } from "@/lib/i18n/dict";
import { dashboard } from "@/lib/server/admin-console";
import { overview, REVIEW_STATUSES } from "@/lib/server/admin-data";
import { adminEnabled, requireAdmin } from "@/lib/server/admin-auth";
import { getSql } from "@/lib/server/db";
import { getDict, getLocale } from "@/lib/server/locale";
import { HealthBadge, JobsTable, Stat } from "./ui";

export default async function AdminHome() {
  const [t, locale] = await Promise.all([getDict(), getLocale()]);
  const A = t.admin;
  const C = A.console;
  if (!adminEnabled()) return <Notice title={A.title} body={A.disabled} />;
  await requireAdmin();
  const sql = getSql();
  if (!sql) return <Notice title={A.title} body={A.noDb} />;
  const [o, d] = await Promise.all([overview(sql, dateKey()), dashboard(sql)]);
  const fmt = (x: Date | null) => (x ? x.toLocaleDateString(locale === "fr" ? "fr-CA" : "en-CA", { timeZone: "America/Toronto" }) : "—");
  return (
    <div className="space-y-8">
      <h1 className="text-4xl font-extrabold">{A.title}</h1>

      <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3" data-testid="dashboard-totals">
        <Stat label={C.d.questions} value={d.totals.questions} href="/admin/questions?status=approved" />
        <Stat label={C.d.approved} value={d.totals.approved} href="/admin/questions?status=approved" />
        <Stat label={C.d.awaiting} value={d.totals.awaiting} href="/admin/questions?status=in_review" testId="count-in_review" />
        <Stat label={C.d.acceptedAnswers} value={d.totals.accepted_answers} />
        <Stat label={C.d.entities} value={d.totals.entities} href="/admin/data" />
        <Stat label={C.d.pending} value={d.totals.pending} href="/admin/submissions" testId="count-pending" />
      </ul>

      <section className="space-y-2">
        <h2 className="font-bold">{A.overview.questions}</h2>
        <ul className="flex flex-wrap gap-2 text-sm">
          {REVIEW_STATUSES.map((s) => (
            <li key={s}>
              <Link href={`/admin/questions?status=${s}`} className="rounded-full border border-border px-3 py-1 hover:bg-muted" data-testid={`status-${s}`}>
                {A.status[s]}: <strong className="tabular-nums">{o.questions[s] ?? 0}</strong>
              </Link>
            </li>
          ))}
        </ul>
        <ul className="space-y-1 text-sm">
          <li>
            <Link href="/admin/appeals" className="underline">
              {A.overview.openAppeals}: <strong>{o.openAppeals}</strong>
            </Link>
          </li>
          <li>
            <Link href="/admin/names" className="underline">
              {A.overview.namedPlayers}: <strong>{o.namedPlayers}</strong>
            </Link>
          </li>
          <li>{A.overview.daily(o.daily.started, o.daily.finished)}</li>
        </ul>
      </section>

      <section className="space-y-2">
        <h2 className="font-bold">{C.d.byCategory}</h2>
        <ul className="grid gap-1 text-sm sm:grid-cols-2" data-testid="dashboard-categories">
          {d.categories.map((c) => (
            <li key={c.category_id} className="flex items-center gap-2">
              <Link href={`/admin/questions?status=approved&category=${c.category_id}`} className="w-40 shrink-0 truncate underline">
                {CATEGORY_LABELS[c.category_id as CategoryId]?.[locale] ?? c.category_id}
              </Link>
              <span className="h-2 rounded bg-[var(--line-blue)]" style={{ width: `${Math.max(2, (100 * c.approved) / Math.max(1, d.totals.approved))}%` }} aria-hidden />
              <span className="tabular-nums text-muted-foreground">{C.d.of(c.approved, c.total)}</span>
            </li>
          ))}
        </ul>
      </section>

      <section className="space-y-2">
        <h2 className="font-bold">
          <Link href="/admin/data" className="underline">
            {C.d.sources}
          </Link>
        </h2>
        <ul className="grid gap-2 sm:grid-cols-2" data-testid="dashboard-sources">
          {d.sources.map((s) => (
            <li key={s.id} className="tile flex items-center justify-between gap-2 p-3 text-sm">
              <span>
                <strong className="block">{s.name}</strong>
                <span className="text-muted-foreground">
                  {C.records(s.records)} · {C.lastRetrieved}: {fmt(s.lastRetrieved)}
                </span>
              </span>
              <HealthBadge health={s.health} label={C.health[s.health]} />
            </li>
          ))}
        </ul>
      </section>

      <section className="space-y-2">
        <h2 className="font-bold">{C.d.latestJobs}</h2>
        <JobsTable jobs={d.jobs} C={C} locale={locale} />
      </section>
    </div>
  );
}

function Notice({ title, body }: { title: string; body: string }) {
  return (
    <div className="space-y-4 py-10">
      <h1 className="text-4xl font-extrabold">{title}</h1>
      <p className="text-muted-foreground">{body}</p>
    </div>
  );
}
