import Link from "next/link";
import { aiView, recentDecisions } from "@/lib/server/admin-console";
import { requireAdmin } from "@/lib/server/admin-auth";
import { getSql } from "@/lib/server/db";
import { getDict, getLocale } from "@/lib/server/locale";
import { saveAiAction } from "../actions";
import { btnCls, inputCls, Msg, msgText } from "../ui";

const KINDS = ["all", "ai", "admin", "auto"] as const;

export default async function AdminAi({ searchParams }: PageProps<"/admin/ai">) {
  await requireAdmin();
  const [t, locale] = await Promise.all([getDict(), getLocale()]);
  const A = t.admin;
  const C = A.console;
  const sql = getSql();
  if (!sql) return <p>{A.noDb}</p>;
  const sp = await searchParams;
  const m = typeof sp.msg === "string" ? sp.msg : undefined;
  const kind = (KINDS as readonly string[]).includes(String(sp.kind)) ? (sp.kind as (typeof KINDS)[number]) : "all";
  const [v, decisions] = await Promise.all([aiView(sql), recentDecisions(sql, kind)]);
  const s = v.settings;
  const usd = (n: number) => n.toLocaleString(locale === "fr" ? "fr-CA" : "en-CA", { style: "currency", currency: "USD", maximumFractionDigits: 4 });
  const when = (d: Date) => d.toLocaleString(locale === "fr" ? "fr-CA" : "en-CA", { timeZone: "America/Toronto", dateStyle: "short", timeStyle: "short" });

  return (
    <div className="space-y-8">
      <h1 className="text-3xl font-extrabold">{C.ai.title}</h1>
      <Msg ok={m === "ok"} text={msgText(A, m)} />
      <p className={`text-sm font-bold ${v.env.hasKey ? "" : "text-destructive"}`} data-testid="ai-key">
        {v.env.hasKey ? C.ai.keyYes : C.ai.keyNo}
      </p>

      <section className="space-y-3 rounded-xl border border-border p-4">
        <h2 className="font-bold">{C.ai.settings}</h2>
        <p className="text-xs text-muted-foreground">{C.ai.help}</p>
        {v.migrationNeeded ? (
          <p className="text-sm text-destructive">{C.migrationNeeded}</p>
        ) : (
          <form action={saveAiAction} className="grid gap-3 sm:grid-cols-2" data-testid="ai-form">
            <Field label={C.ai.enabled} hint={C.ai.envIs(v.env.enabled ? C.ai.on : C.ai.off)}>
              <select name="enabled" defaultValue={s?.enabled === null || s?.enabled === undefined ? "" : s.enabled ? "on" : "off"} className={inputCls}>
                <option value="">{C.ai.useDefault}</option>
                <option value="on">{C.ai.on}</option>
                <option value="off">{C.ai.off}</option>
              </select>
            </Field>
            <Field label={C.ai.model} hint={C.ai.envIs(v.env.model)}>
              <select name="model" defaultValue={s?.model ?? ""} className={inputCls}>
                <option value="">{C.ai.useDefault}</option>
                {v.models.map((x) => (
                  <option key={x} value={x}>
                    {x}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={C.ai.effort} hint={C.ai.envIs(v.env.effort)}>
              <select name="effort" defaultValue={s?.effort ?? ""} className={inputCls}>
                <option value="">{C.ai.useDefault}</option>
                {["low", "medium", "high"].map((x) => (
                  <option key={x} value={x}>
                    {x}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={C.ai.budget} hint={C.ai.envIs(String(v.env.monthlyBudgetUsd))}>
              <input name="budget" inputMode="decimal" defaultValue={s?.monthly_budget_usd ?? ""} className={inputCls} data-testid="ai-budget" />
            </Field>
            <Field label={C.ai.maxRequests} hint={C.ai.envIs(String(v.env.maxRequestsPerRun))}>
              <input name="maxRequests" inputMode="numeric" defaultValue={s?.max_requests_per_run ?? ""} className={inputCls} />
            </Field>
            <Field label={C.ai.minPlayers} hint={C.ai.envIs(String(v.env.minPlayers))}>
              <input name="minPlayers" inputMode="numeric" defaultValue={s?.min_players ?? ""} className={inputCls} />
            </Field>
            <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
              <button className={`${btnCls} bg-[var(--line-blue)] text-white`} data-testid="ai-save">
                {C.ai.save}
              </button>
              {s?.updated_by && <span className="text-xs text-muted-foreground">{C.ai.updated(s.updated_by)}</span>}
            </div>
          </form>
        )}
        <p className="text-sm" data-testid="ai-effective">
          <strong>{C.ai.effective}:</strong> {v.effective.enabled ? C.ai.on : C.ai.off} · {v.effective.model} · {v.effective.effort} · {usd(v.effective.monthlyBudgetUsd)}/
          {C.ai.month.toLowerCase()} · {v.effective.maxRequestsPerRun} · {v.effective.minPlayers}
        </p>
      </section>

      <section className="space-y-2">
        <h2 className="font-bold">{C.ai.usage}</h2>
        <p className="text-sm" data-testid="ai-month">
          <strong>{C.ai.thisMonth}:</strong> {v.month.requests} {C.ai.requests.toLowerCase()} · {v.month.failures} {C.ai.failures.toLowerCase()} ·{" "}
          {v.month.input.toLocaleString()} / {v.month.output.toLocaleString()} · {usd(v.month.cost)} / {usd(v.effective.monthlyBudgetUsd)}
        </p>
        {v.byMonth.length > 0 && (
          <div className="overflow-x-auto rounded-xl border border-border">
            <table className="w-full text-left text-sm">
              <thead className="bg-muted text-xs uppercase">
                <tr>
                  {[C.ai.month, C.ai.purpose, C.ai.model, C.ai.requests, C.ai.failures, C.ai.tokens, C.ai.cost].map((h) => (
                    <th key={h} className="px-3 py-2">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {v.byMonth.map((r, i) => (
                  <tr key={i} className="border-t border-border">
                    <td className="px-3 py-2">{r.month}</td>
                    <td className="px-3 py-2">{r.purpose}</td>
                    <td className="px-3 py-2 font-mono text-xs">{r.model}</td>
                    <td className="px-3 py-2 tabular-nums">{r.requests}</td>
                    <td className="px-3 py-2 tabular-nums">{r.failures}</td>
                    <td className="px-3 py-2 tabular-nums">
                      {r.input.toLocaleString()} / {r.output.toLocaleString()}
                    </td>
                    <td className="px-3 py-2 tabular-nums">{usd(r.cost)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="space-y-2">
        <h2 className="font-bold">{C.ai.decisions}</h2>
        <div className="flex flex-wrap gap-2">
          {KINDS.map((k) => (
            <Link key={k} href={`/admin/ai?kind=${k}`} className={`rounded-full border border-border px-3 py-1 text-sm font-bold ${k === kind ? "bg-muted" : ""}`}>
              {C.ai.kinds[k]}
            </Link>
          ))}
        </div>
        {decisions.length === 0 ? (
          <p className="text-sm text-muted-foreground">{A.noRows}</p>
        ) : (
          <ul className="divide-y divide-border rounded-xl border border-border text-sm" data-testid="decision-list">
            {decisions.map((d) => (
              <li key={d.id} className="px-3 py-2">
                <strong>“{d.input}”</strong> → {C.sub.decisions[d.decision] ?? d.decision}
                {d.confidence !== null && ` (${C.sub.confidence(d.confidence)})`} · {d.reviewer} · {when(d.created_at)}
                <Link href={`/admin/questions/${encodeURIComponent(d.question_id)}`} className="ml-2 font-mono text-xs underline">
                  {d.question_id}
                </Link>
                {d.reasoning && <span className="block text-muted-foreground">{d.reasoning}</span>}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint: string; children: React.ReactNode }) {
  return (
    <label className="space-y-1 text-sm">
      <span className="font-bold">{label}</span>
      {children}
      <span className="block text-xs text-muted-foreground">{hint}</span>
    </label>
  );
}
