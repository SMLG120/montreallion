import Link from "next/link";
import { listQueue, queueCounts, type QueueView } from "@/lib/server/admin-console";
import { requireAdmin } from "@/lib/server/admin-auth";
import { getSql } from "@/lib/server/db";
import { getDict, getLocale } from "@/lib/server/locale";
import { decideAction } from "../actions";
import { btnCls, inputCls, Msg, msgText } from "../ui";

const VIEWS: QueueView[] = ["open", "auto", "reviewed"];
const DECISIONS = ["valid", "valid_missing", "incorrect", "duplicate", "ambiguous", "outdated"] as const;

export default async function AdminSubmissions({ searchParams }: PageProps<"/admin/submissions">) {
  await requireAdmin();
  const [t, locale] = await Promise.all([getDict(), getLocale()]);
  const A = t.admin;
  const C = A.console;
  const sql = getSql();
  if (!sql) return <p>{A.noDb}</p>;
  const sp = await searchParams;
  const view = (VIEWS as string[]).includes(String(sp.view)) ? (sp.view as QueueView) : "open";
  const m = typeof sp.msg === "string" ? sp.msg : undefined;
  const [rows, counts] = await Promise.all([listQueue(sql, view), queueCounts(sql)]);
  const when = (d: Date) => d.toLocaleString(locale === "fr" ? "fr-CA" : "en-CA", { timeZone: "America/Toronto", dateStyle: "short", timeStyle: "short" });

  return (
    <div className="space-y-4">
      <h1 className="text-3xl font-extrabold">{C.sub.title}</h1>
      <p className="text-sm text-muted-foreground">{C.sub.help}</p>
      <Msg ok={m === "ok"} text={msgText(A, m)} />
      <div className="flex flex-wrap gap-2">
        {VIEWS.map((v) => (
          <Link
            key={v}
            href={`/admin/submissions?view=${v}`}
            className={`rounded-full border border-border px-3 py-1 text-sm font-bold ${v === view ? "bg-muted" : ""}`}
            aria-current={v === view ? "page" : undefined}
          >
            {C.sub.views[v]} ({counts[v] ?? 0})
          </Link>
        ))}
      </div>
      {rows.length === 0 ? (
        <p className="text-muted-foreground">{A.noRows}</p>
      ) : (
        <ul className="space-y-4" data-testid="submission-list">
          {rows.map((r) => (
            <li key={r.id} id={`entry-${r.id}`} className="space-y-3 rounded-xl border border-border p-4" data-testid="submission-row">
              <div>
                <Link href={`/admin/questions/${encodeURIComponent(r.question_id)}`} className="text-sm underline">
                  {locale === "fr" ? r.prompt_fr : r.prompt_en}
                </Link>
                <p className="text-2xl font-extrabold">“{r.sample_input}”</p>
                <p className="text-xs text-muted-foreground">
                  <span className="font-mono">{r.normalized_answer}</span> · {C.sub.counts(r.submission_count, r.player_count)} · {when(r.last_seen_at)}
                  {view !== "open" && ` · ${C.sub.decisions[r.validation_status] ?? r.validation_status}`}
                </p>
              </div>
              {r.nearest.length > 0 && (
                <p className="text-sm">
                  <span className="font-bold">{C.sub.nearest}: </span>
                  {r.nearest.map((a) => a.label).join(" · ")}
                </p>
              )}
              {r.reviews.length > 0 && (
                <details className="text-sm" open={r.reviews.some((x) => x.reviewer.startsWith("ai:"))}>
                  <summary className="cursor-pointer font-bold">{C.sub.reviews}</summary>
                  <ul className="mt-2 space-y-2">
                    {r.reviews.map((x, i) => {
                      const ev = (x.evidence ?? {}) as { sources?: string[]; notes?: string[] };
                      return (
                        <li key={i} className="rounded-lg bg-muted p-2" data-testid="submission-review">
                          <strong>{x.reviewer}</strong>: {C.sub.decisions[x.decision] ?? x.decision}
                          {x.confidence !== null && ` · ${C.sub.confidence(x.confidence)}`}
                          {x.canonical_answer && ` · “${x.canonical_answer}”`}
                          {x.reasoning && <span className="block text-muted-foreground">{x.reasoning}</span>}
                          {ev.sources && ev.sources.length > 0 && (
                            <span className="block">
                              {C.sub.sources}:{" "}
                              {ev.sources.map((u) =>
                                /^https:\/\//.test(u) ? (
                                  <a key={u} href={u} className="mr-2 underline" rel="noreferrer noopener" target="_blank">
                                    {u.replace(/^https:\/\//, "")}
                                  </a>
                                ) : (
                                  <span key={u} className="mr-2 font-mono text-xs">
                                    {u}
                                  </span>
                                ),
                              )}
                            </span>
                          )}
                          {ev.notes && ev.notes.length > 0 && <span className="block text-xs text-destructive">{ev.notes.join(" · ")}</span>}
                        </li>
                      );
                    })}
                  </ul>
                </details>
              )}
              {r.review_status !== "reviewed" && (
                <form action={decideAction} className="grid gap-2 sm:grid-cols-2" data-testid="decide-form">
                  <input type="hidden" name="id" value={r.id} />
                  <input type="hidden" name="view" value={view} />
                  <select name="answer" className={inputCls} aria-label={C.sub.countAs} defaultValue="">
                    <option value="">{C.sub.countAs}</option>
                    {r.nearest.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.label}
                      </option>
                    ))}
                  </select>
                  <input name="canonical" maxLength={200} placeholder={C.sub.canonical} className={inputCls} />
                  <input name="note" maxLength={500} placeholder={C.sub.note} className={`${inputCls} sm:col-span-2`} />
                  <div className="flex flex-wrap gap-2 sm:col-span-2">
                    {DECISIONS.map((d) => (
                      <button
                        key={d}
                        name="decision"
                        value={d}
                        className={`${btnCls} ${d === "valid" ? "bg-[var(--line-green)] text-black" : d === "incorrect" ? "bg-destructive text-white" : "border border-border"}`}
                        data-testid={`decide-${d}`}
                      >
                        {C.sub.decisions[d]}
                      </button>
                    ))}
                  </div>
                </form>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
