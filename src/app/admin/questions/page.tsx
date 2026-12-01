import Link from "next/link";
import { CATEGORY_LABELS } from "@/lib/i18n/dict";
import type { CategoryId } from "@/lib/game/types";
import { listQuestions, REVIEW_STATUSES, type ReviewStatus } from "@/lib/server/admin-data";
import { requireAdmin } from "@/lib/server/admin-auth";
import { getSql } from "@/lib/server/db";
import { getDict, getLocale } from "@/lib/server/locale";
import { btnCls, inputCls } from "../ui";

export default async function AdminQuestions({ searchParams }: PageProps<"/admin/questions">) {
  await requireAdmin();
  const [t, locale] = await Promise.all([getDict(), getLocale()]);
  const A = t.admin;
  const sql = getSql();
  if (!sql) return <p>{A.noDb}</p>;
  const sp = await searchParams;
  const status = (REVIEW_STATUSES as string[]).includes(String(sp.status)) ? (sp.status as ReviewStatus) : "in_review";
  const q = typeof sp.q === "string" ? sp.q.slice(0, 100) : "";
  const category = typeof sp.category === "string" && sp.category in CATEGORY_LABELS ? sp.category : "";
  const difficulty = typeof sp.difficulty === "string" && ["easy", "medium", "hard", "none"].includes(sp.difficulty) ? sp.difficulty : "";
  const rows = await listQuestions(sql, status, q, { category, difficulty });
  const C = A.console;
  return (
    <div className="space-y-4">
      <h1 className="text-3xl font-extrabold">{A.nav.questions}</h1>
      <div className="flex flex-wrap gap-2">
        {REVIEW_STATUSES.map((s) => (
          <Link
            key={s}
            href={`/admin/questions?status=${s}`}
            className={`rounded-full border border-border px-3 py-1 text-sm font-bold ${s === status ? "bg-muted" : ""}`}
            aria-current={s === status ? "page" : undefined}
          >
            {A.status[s]}
          </Link>
        ))}
      </div>
      <form className="grid gap-2 sm:grid-cols-[1fr_auto_auto_auto]" data-testid="question-filters">
        <input type="hidden" name="status" value={status} />
        <input name="q" defaultValue={q} placeholder={A.search} className={inputCls} />
        <select name="category" defaultValue={category} className={inputCls} aria-label={C.filters.allCategories}>
          <option value="">{C.filters.allCategories}</option>
          {(Object.keys(CATEGORY_LABELS) as CategoryId[]).map((c) => (
            <option key={c} value={c}>
              {CATEGORY_LABELS[c][locale]}
            </option>
          ))}
        </select>
        <select name="difficulty" defaultValue={difficulty} className={inputCls} aria-label={C.filters.allDifficulties}>
          <option value="">{C.filters.allDifficulties}</option>
          {(["easy", "medium", "hard"] as const).map((d) => (
            <option key={d} value={d}>
              {t.difficulty[d]}
            </option>
          ))}
          <option value="none">{C.filters.noDifficulty}</option>
        </select>
        <button className={`${btnCls} border border-border`}>OK</button>
      </form>

      {rows.length === 0 ? (
        <p className="text-muted-foreground">{A.noRows}</p>
      ) : (
        <ul className="divide-y divide-border rounded-xl border border-border" data-testid="question-list">
          {rows.map((r) => (
            <li key={r.id}>
              <Link href={`/admin/questions/${encodeURIComponent(r.id)}`} className="block px-4 py-3 hover:bg-muted" data-testid="question-row">
                <span className="block text-xs uppercase tracking-wider text-muted-foreground">
                  {CATEGORY_LABELS[r.category_id as CategoryId]?.[locale] ?? r.category_id} · {r.template ?? r.verification} · {A.answers(r.answers)}
                  {r.difficulty && ` · ${t.difficulty[r.difficulty as "easy" | "medium" | "hard"] ?? r.difficulty}`}
                  {r.reviewed_by && ` · ${r.reviewed_by}`}
                </span>
                <span className="block font-bold">{locale === "fr" ? r.prompt_fr : r.prompt_en}</span>
                <span className="block font-mono text-xs text-muted-foreground">{r.id}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
