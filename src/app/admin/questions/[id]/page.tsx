import Link from "next/link";
import { notFound } from "next/navigation";
import { questionExtras } from "@/lib/server/admin-console";
import { getQuestion } from "@/lib/server/admin-data";
import { requireAdmin } from "@/lib/server/admin-auth";
import { getSql } from "@/lib/server/db";
import { getDict, getLocale } from "@/lib/server/locale";
import { addAliasAction, editQuestionAction, mergeAction, review } from "../../actions";
import { areaCls, btnCls, inputCls, Msg, msgText } from "../../ui";

export default async function AdminQuestion({ params, searchParams }: PageProps<"/admin/questions/[id]">) {
  await requireAdmin();
  const [t, locale] = await Promise.all([getDict(), getLocale()]);
  const A = t.admin;
  const sql = getSql();
  if (!sql) return <p>{A.noDb}</p>;
  const id = decodeURIComponent((await params).id);
  const q = await getQuestion(sql, id);
  if (!q) notFound();
  const { msg, err } = await searchParams;
  const m = typeof msg === "string" ? msg : undefined;
  const C = A.console;
  const x = await questionExtras(sql, q.id, q.content_hash);
  const pct = (v: number | null) => (v === null ? "—" : `${Math.round(v * 100)}%`);
  const when = (d: Date) => d.toLocaleString(locale === "fr" ? "fr-CA" : "en-CA", { timeZone: "America/Toronto", dateStyle: "short", timeStyle: "short" });

  return (
    <article className="space-y-6">
      <Link href={`/admin/questions?status=${q.review_status}`} className="text-sm underline">
        ← {A.back}
      </Link>
      <Msg ok={m === "ok"} text={msgText(A, m) && `${msgText(A, m)}${typeof err === "string" ? ` (${err})` : ""}`} />
      {x.migrationNeeded && <p className="text-sm text-destructive">{C.migrationNeeded}</p>}
      <header className="space-y-2">
        <p className="text-xs uppercase tracking-wider text-muted-foreground">
          <span data-testid="admin-status">{A.status[q.review_status]}</span> · {q.category_id} · {q.scope} · {q.verification}
          {q.generator && ` · ${q.generator.template} (${q.generator.concept})`}
        </p>
        <h1 className="text-2xl font-extrabold">{q.prompt_en}</h1>
        <p className="text-xl font-bold opacity-80" lang="fr">
          {q.prompt_fr}
        </p>
        <p className="font-mono text-xs text-muted-foreground">{q.id}</p>
      </header>

      <dl className="grid gap-3 text-sm sm:grid-cols-[10rem_1fr]">
        <dt className="font-bold">{A.eligibility}</dt>
        <dd>
          {q.eligibility_en}
          <br />
          <span lang="fr" className="opacity-80">
            {q.eligibility_fr}
          </span>
        </dd>
        <dt className="font-bold">{A.sources}</dt>
        <dd>
          <ul className="space-y-1">
            {q.sources.map((s) => (
              <li key={s.url}>
                <a href={s.url} className="underline" rel="noreferrer noopener" target="_blank">
                  {s.title}
                </a>{" "}
                <span className="text-muted-foreground">
                  · {s.license} · {s.retrieved}
                </span>
              </li>
            ))}
          </ul>
        </dd>
        <dt className="font-bold">{C.edit.difficulty}</dt>
        <dd data-testid="admin-difficulty">
          {x.editable.difficulty ? t.difficulty[x.editable.difficulty as "easy" | "medium" | "hard"] : "—"} ·{" "}
          <span className="text-muted-foreground">
            {C.answers.observed(x.observed.level && t.difficulty[x.observed.level], x.observed.successRate, x.observed.players)}
          </span>
        </dd>
        <dt className="font-bold">{A.estBasis}</dt>
        <dd>{q.est_basis}</dd>
        <dt className="font-bold">{A.ambiguous}</dt>
        <dd className="font-mono">{q.ambiguous_keys.join(", ") || "—"}</dd>
        <dt className="font-bold">{A.hash}</dt>
        <dd className="font-mono">{q.content_hash}</dd>
      </dl>

      <form action={review} className="space-y-3 rounded-xl border border-border p-4">
        <input type="hidden" name="id" value={q.id} />
        <input type="hidden" name="hash" value={q.content_hash} />
        <input name="note" maxLength={500} placeholder={A.note} className={inputCls} data-testid="review-note" />
        <div className="flex flex-wrap gap-2">
          <button name="status" value="approved" className={`${btnCls} bg-[var(--line-green)] text-black`} data-testid="review-approve">
            {A.approve}
          </button>
          <button name="status" value="rejected" className={`${btnCls} bg-destructive text-white`} data-testid="review-reject">
            {A.reject}
          </button>
          <button name="status" value="in_review" className={`${btnCls} border border-border`}>
            {A.toReview}
          </button>
        </div>
      </form>

      <section className="space-y-2">
        <h2 className="font-bold" id="answers">
          {A.answers(q.answers.length)}
        </h2>
        <div className="overflow-x-auto rounded-xl border border-border">
          <table className="w-full text-left text-sm">
            <thead className="bg-muted text-xs uppercase">
              <tr>
                <th className="px-3 py-2">EN / FR</th>
                <th className="px-3 py-2">est</th>
                <th className="px-3 py-2">{A.players}</th>
                <th className="px-3 py-2">{C.answers.discovery}</th>
                <th className="px-3 py-2">{C.answers.frequency}</th>
                <th className="px-3 py-2">{C.answers.estScore}</th>
                <th className="px-3 py-2">{C.answers.liveScore}</th>
                <th className="px-3 py-2">{A.aliases}</th>
              </tr>
            </thead>
            <tbody>
              {q.answers.map((a) => (
                <tr key={a.id} className="border-t border-border align-top">
                  <td className="px-3 py-2">
                    <span className="font-bold">{a.label_en}</span>
                    {a.label_fr && a.label_fr !== a.label_en && <span className="block opacity-80">{a.label_fr}</span>}
                    <span className="block font-mono text-xs text-muted-foreground">{a.refs.join(" ") || a.slug}</span>
                  </td>
                  <td className="px-3 py-2 tabular-nums">{a.est_weight}</td>
                  <td className="px-3 py-2 tabular-nums">{a.players ?? 0}</td>
                  <td className="px-3 py-2 tabular-nums">{pct(x.stats[a.slug]?.discoveryRate ?? null)}</td>
                  <td className="px-3 py-2 tabular-nums">{pct(x.stats[a.slug]?.frequency ?? null)}</td>
                  <td className="px-3 py-2 tabular-nums">{x.stats[a.slug]?.estimatedScore ?? "—"}</td>
                  <td className="px-3 py-2 tabular-nums">
                    {x.stats[a.slug]?.liveScore ?? "—"}
                    {x.stats[a.slug] && <span className="block text-xs text-muted-foreground">{C.answers.basis[x.stats[a.slug].basis]}</span>}
                  </td>
                  <td className="px-3 py-2 text-xs">
                    {a.aliases.map((al, i) => (
                      <span key={i} className="mr-1 inline-block rounded bg-muted px-1.5 py-0.5">
                        {al.alias}
                        {al.source !== "seed" && <em className="ml-1 text-muted-foreground">({al.source === "appeal" ? A.fromAppeal : al.source})</em>}
                      </span>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <form action={addAliasAction} className="grid gap-2 rounded-xl border border-border p-4 sm:grid-cols-[1fr_1fr_auto]" data-testid="alias-form">
        <input type="hidden" name="id" value={q.id} />
        <select name="answer" required className={inputCls} aria-label={C.answers.answer} defaultValue="">
          <option value="" disabled>
            {C.answers.answer}
          </option>
          {[...q.answers].sort((a, b) => a.label_en.localeCompare(b.label_en)).map((a) => (
            <option key={a.slug} value={a.slug}>
              {a.label_en}
            </option>
          ))}
        </select>
        <input name="alias" required maxLength={120} placeholder={C.answers.alias} className={inputCls} data-testid="alias-input" />
        <button className={`${btnCls} border border-border`} data-testid="alias-add">
          {C.answers.add}
        </button>
        <p className="text-xs text-muted-foreground sm:col-span-3">{C.answers.addHelp}</p>
      </form>

      <section className="space-y-2 rounded-xl border border-border p-4" id="merge">
        <h2 className="font-bold">{C.answers.mergeTitle}</h2>
        <p className="text-xs text-muted-foreground">{C.answers.mergeHelp}</p>
        <form action={mergeAction} className="grid gap-2 sm:grid-cols-[1fr_1fr]" data-testid="merge-form">
          <input type="hidden" name="id" value={q.id} />
          {(["from", "into"] as const).map((k) => (
            <select key={k} name={k} required className={inputCls} aria-label={k === "from" ? C.answers.mergeFrom : C.answers.mergeInto} defaultValue="">
              <option value="" disabled>
                {k === "from" ? C.answers.mergeFrom : C.answers.mergeInto}
              </option>
              {[...q.answers].sort((a, b) => a.label_en.localeCompare(b.label_en)).map((a) => (
                <option key={a.slug} value={a.slug}>
                  {a.label_en} ({a.slug})
                </option>
              ))}
            </select>
          ))}
          <input name="note" maxLength={500} placeholder={A.note} className={inputCls} />
          <button className={`${btnCls} border border-border`} data-testid="merge-submit">
            {C.answers.merge}
          </button>
        </form>
        {x.merges.length > 0 && (
          <ul className="text-sm">
            {x.merges.map((mg) => (
              <li key={mg.from_slug}>{C.answers.merged(mg.from_slug, mg.into_slug, mg.reviewer)}</li>
            ))}
          </ul>
        )}
      </section>

      <section className="space-y-3 rounded-xl border border-border p-4" id="edit">
        <h2 className="font-bold">{C.edit.title}</h2>
        <p className="text-xs text-muted-foreground">{C.edit.help}</p>
        <form action={editQuestionAction} className="grid gap-3 sm:grid-cols-2" data-testid="edit-form">
          <input type="hidden" name="id" value={q.id} />
          <input type="hidden" name="hash" value={q.content_hash} />
          {(
            [
              ["prompt_en", C.edit.promptEn, q.prompt_en, 300, "en"],
              ["prompt_fr", C.edit.promptFr, q.prompt_fr, 300, "fr"],
              ["eligibility_en", C.edit.eligibilityEn, q.eligibility_en, 600, "en"],
              ["eligibility_fr", C.edit.eligibilityFr, q.eligibility_fr, 600, "fr"],
              ["explanation_en", C.edit.explanationEn, x.editable.explanation_en ?? "", 1000, "en"],
              ["explanation_fr", C.edit.explanationFr, x.editable.explanation_fr ?? "", 1000, "fr"],
            ] as const
          ).map(([name, label, value, max, lang]) => (
            <label key={name} className="space-y-1 text-sm">
              <span className="font-bold">{label}</span>
              <textarea name={name} defaultValue={value} maxLength={max} rows={name.startsWith("prompt") ? 2 : 3} lang={lang} className={areaCls} data-testid={`edit-${name}`} />
            </label>
          ))}
          <label className="space-y-1 text-sm">
            <span className="font-bold">{C.edit.difficulty}</span>
            <select name="difficulty" defaultValue={x.editable.difficulty ?? ""} className={inputCls}>
              <option value="">—</option>
              {(["easy", "medium", "hard"] as const).map((d) => (
                <option key={d} value={d}>
                  {t.difficulty[d]}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1 text-sm">
            <span className="font-bold">{A.note}</span>
            <input name="note" maxLength={500} className={inputCls} />
          </label>
          <div className="sm:col-span-2">
            <button className={`${btnCls} bg-[var(--line-blue)] text-white`} data-testid="edit-save">
              {C.edit.save}
            </button>
          </div>
        </form>
        {x.edits.length > 0 && (
          <div className="space-y-1 text-sm">
            <h3 className="font-bold">{C.edit.history}</h3>
            <ul>
              {x.edits.map((e, i) => (
                <li key={i}>
                  {e.reviewer} · {when(e.created_at)}
                  {e.note && ` — ${e.note}`}
                  {!e.current && <em className="text-muted-foreground"> ({C.edit.outdated})</em>}
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      {q.reviews.length > 0 && (
        <section className="space-y-2">
          <h2 className="font-bold">{A.history}</h2>
          <ul className="space-y-1 text-sm">
            {q.reviews.map((r, i) => (
              <li key={i}>
                <strong>{A.status[r.status]}</strong> · {r.reviewer} · {r.created_at.toLocaleString(locale === "fr" ? "fr-CA" : "en-CA", { timeZone: "America/Toronto" })}
                {r.note && ` — ${r.note}`}
                {!r.current && <em className="text-muted-foreground"> ({A.outdated})</em>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </article>
  );
}
