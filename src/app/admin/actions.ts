"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import { reviewQuestion, resolveAppeal, resetName } from "@/lib/server/admin-data";
import { clearAdminCookie, requireAdmin, setAdminCookie, tokenMatches } from "@/lib/server/admin-auth";
import {
  addAnswerAlias, decideLink, decideSubmission, editQuestion, mergeAnswers, requestIngestion, saveAiSettings,
} from "@/lib/server/admin-console";
import { getSql } from "@/lib/server/db";
import { rateLimit } from "@/lib/server/http";

// Every action re-checks the admin cookie: actions are public POST endpoints (Next checks Origin for CSRF).

function db() {
  const sql = getSql();
  if (!sql) redirect("/admin");
  return sql;
}

const str = (f: FormData, k: string) => String(f.get(k) ?? "");

export async function login(form: FormData) {
  if (!(await rateLimit("admin-login", 5))) redirect("/admin/login?error=rate");
  const reviewer = str(form, "reviewer").replace(/\s+/g, " ").trim().slice(0, 40);
  if (!reviewer || !tokenMatches(str(form, "token"))) redirect("/admin/login?error=bad");
  await setAdminCookie(reviewer);
  redirect("/admin");
}

export async function logout() {
  await clearAdminCookie();
  redirect("/admin/login");
}

const reviewSchema = z.object({
  id: z.string().min(1).max(200),
  status: z.enum(["approved", "rejected", "in_review"]),
  note: z.string().max(500),
  hash: z.string().min(1).max(64),
});

export async function review(form: FormData) {
  const { reviewer } = await requireAdmin();
  const p = reviewSchema.safeParse({ id: str(form, "id"), status: str(form, "status"), note: str(form, "note").trim(), hash: str(form, "hash") });
  if (!p.success) redirect("/admin/questions");
  const r = await reviewQuestion(db(), p.data.id, p.data.status, reviewer, p.data.note, p.data.hash);
  redirect(`/admin/questions/${encodeURIComponent(p.data.id)}?msg=${r}`);
}

const resolveSchema = z.object({
  id: z.coerce.number().int().positive(),
  action: z.enum(["alias", "noted", "rejected"]),
  answer: z.string().max(200),
  note: z.string().max(500),
});

export async function resolve(form: FormData) {
  const { reviewer } = await requireAdmin();
  const p = resolveSchema.safeParse({ id: str(form, "id"), action: str(form, "action"), answer: str(form, "answer"), note: str(form, "note").trim() });
  if (!p.success) redirect("/admin/appeals?msg=not_found");
  const r = await resolveAppeal(db(), p.data.id, p.data.action, reviewer, p.data.note, p.data.answer || undefined);
  redirect(`/admin/appeals?msg=${r}#appeal-${p.data.id}`);
}

export async function clearName(form: FormData) {
  await requireAdmin();
  const id = str(form, "player");
  if (!/^[0-9a-f-]{36}$/.test(id)) redirect("/admin/names");
  await resetName(db(), id);
  redirect("/admin/names?msg=ok");
}

/* ------------------------------------------------------------------ step 10: console */
// Each action checks the admin session itself (`requireAdmin`), validates its input with zod, and redirects with a
// message code; no action returns data to the client.

const editSchema = z.object({
  id: z.string().min(1).max(200),
  hash: z.string().min(1).max(64),
  note: z.string().max(500),
  prompt_en: z.string().max(300),
  prompt_fr: z.string().max(300),
  eligibility_en: z.string().max(600),
  eligibility_fr: z.string().max(600),
  explanation_en: z.string().max(1000),
  explanation_fr: z.string().max(1000),
  difficulty: z.enum(["", "easy", "medium", "hard"]),
});

export async function editQuestionAction(form: FormData) {
  const { reviewer } = await requireAdmin();
  const keys = ["id", "hash", "note", "prompt_en", "prompt_fr", "eligibility_en", "eligibility_fr", "explanation_en", "explanation_fr", "difficulty"] as const;
  const p = editSchema.safeParse(Object.fromEntries(keys.map((k) => [k, str(form, k)])));
  if (!p.success) redirect("/admin/questions");
  const { id, hash, note, difficulty, ...text } = p.data;
  const r = await editQuestion(db(), id, { ...text, difficulty: difficulty || null }, reviewer, hash, note.trim());
  redirect(`/admin/questions/${encodeURIComponent(id)}?msg=${r.result}${r.errors ? `&err=${encodeURIComponent(r.errors.join("; "))}` : ""}#edit`);
}

const aliasSchema = z.object({ id: z.string().min(1).max(200), answer: z.string().min(1).max(200), alias: z.string().min(1).max(120) });

export async function addAliasAction(form: FormData) {
  await requireAdmin();
  const p = aliasSchema.safeParse({ id: str(form, "id"), answer: str(form, "answer"), alias: str(form, "alias").trim() });
  if (!p.success) redirect(`/admin/questions/${encodeURIComponent(str(form, "id"))}?msg=empty_key#answers`);
  const r = await addAnswerAlias(db(), p.data.id, p.data.answer, p.data.alias);
  redirect(`/admin/questions/${encodeURIComponent(p.data.id)}?msg=${r}#answers`);
}

const mergeSchema = z.object({ id: z.string().min(1).max(200), from: z.string().min(1).max(200), into: z.string().min(1).max(200), note: z.string().max(500) });

export async function mergeAction(form: FormData) {
  const { reviewer } = await requireAdmin();
  const p = mergeSchema.safeParse({ id: str(form, "id"), from: str(form, "from"), into: str(form, "into"), note: str(form, "note").trim() });
  if (!p.success) redirect(`/admin/questions/${encodeURIComponent(str(form, "id"))}?msg=bad_answer#merge`);
  const r = await mergeAnswers(db(), p.data.id, p.data.from, p.data.into, reviewer, p.data.note);
  redirect(`/admin/questions/${encodeURIComponent(p.data.id)}?msg=${r}#merge`);
}

const decideSchema = z.object({
  id: z.coerce.number().int().positive(),
  decision: z.enum(["valid", "valid_missing", "incorrect", "duplicate", "ambiguous", "outdated"]),
  answer: z.string().max(200),
  canonical: z.string().max(200),
  note: z.string().max(500),
  view: z.enum(["open", "auto", "reviewed"]),
});

export async function decideAction(form: FormData) {
  const { reviewer } = await requireAdmin();
  const p = decideSchema.safeParse({
    id: str(form, "id"), decision: str(form, "decision"), answer: str(form, "answer"), canonical: str(form, "canonical").trim(),
    note: str(form, "note").trim(), view: str(form, "view") || "open",
  });
  if (!p.success) redirect("/admin/submissions?msg=not_found");
  const r = await decideSubmission(db(), p.data.id, p.data.decision, reviewer, {
    answerSlug: p.data.answer || undefined, canonical: p.data.canonical || undefined, note: p.data.note,
  });
  redirect(`/admin/submissions?view=${p.data.view}&msg=${r}#entry-${p.data.id}`);
}

export async function requestIngestionAction(form: FormData) {
  const { reviewer } = await requireAdmin();
  const source = str(form, "source");
  const kind = str(form, "kind") === "full" ? "full" : "incremental";
  if (!/^[a-z0-9-]{2,40}$/.test(source)) redirect("/admin/data?msg=not_found");
  const r = await requestIngestion(db(), source, reviewer, kind);
  redirect(`/admin/data?msg=${r}`);
}

export async function decideLinkAction(form: FormData) {
  const { reviewer } = await requireAdmin();
  const id = Number(str(form, "id"));
  const decision = str(form, "decision") === "confirmed" ? "confirmed" : "rejected";
  if (!Number.isInteger(id) || id <= 0) redirect("/admin/data?msg=not_found");
  const r = await decideLink(db(), id, decision, reviewer);
  redirect(`/admin/data?msg=${r}#duplicates`);
}

const num = (min: number, max: number) =>
  z.string().transform((v, ctx) => {
    if (v.trim() === "") return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) {
      ctx.addIssue({ code: "custom", message: `${min}–${max}` });
      return z.NEVER;
    }
    return n;
  });

const aiSchema = z.object({
  enabled: z.enum(["", "on", "off"]),
  model: z.string().max(80),
  effort: z.enum(["", "low", "medium", "high"]),
  budget: num(0, 1000),
  maxRequests: num(0, 10000),
  minPlayers: num(1, 1000),
});

export async function saveAiAction(form: FormData) {
  const { reviewer } = await requireAdmin();
  const p = aiSchema.safeParse({
    enabled: str(form, "enabled"), model: str(form, "model"), effort: str(form, "effort"),
    budget: str(form, "budget"), maxRequests: str(form, "maxRequests"), minPlayers: str(form, "minPlayers"),
  });
  if (!p.success) redirect("/admin/ai?msg=invalid");
  const d = p.data;
  const r = await saveAiSettings(db(), {
    enabled: d.enabled === "" ? null : d.enabled === "on",
    model: d.model || null,
    effort: d.effort || null,
    monthlyBudgetUsd: d.budget,
    maxRequestsPerRun: d.maxRequests === null ? null : Math.round(d.maxRequests),
    minPlayers: d.minPlayers === null ? null : Math.round(d.minPlayers),
  }, reviewer);
  redirect(`/admin/ai?msg=${r}`);
}
