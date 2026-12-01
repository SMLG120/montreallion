import "server-only";
/**
 * Admin console data and decisions added in Montréallion 2.0 step 10: dashboard, question edits, answer aliases and
 * merges, the unknown-answer queue, data sources, and AI settings. Every function here is called only from admin pages
 * and server actions, which check the admin session first (`requireAdmin`). No secret is ever returned: the AI key is
 * reported as configured or not.
 */
import { invalidateBank } from "@/lib/game/bank";
import { answerRarityStats } from "@/lib/game/scoring";
import { observedDifficulty } from "@/lib/game/difficulty";
import { aiConfig, loadAiSettings, MODELS, withSettings, type AiConfig } from "./llm";
import { nearestAnswers } from "./referee";
import { addAlias, decide, loadQuestion, type HumanDecision } from "./unknown-answers";
import { loadPlayCounts } from "./play-stats";
import { applyAnswerMerges, applyQuestionEdit, checkEdit, editedHash, EDITABLE_FIELDS, type QuestionEdit } from "./content-overrides";
import type { Sql } from "./db";

/** A query against a table that a not-yet-applied migration creates: show "needs migration" instead of failing. */
async function orMissing<T>(p: Promise<T[]>, fallback: T[]): Promise<{ value: T[]; missing: boolean }> {
  try {
    return { value: [...(await p)], missing: false };
  } catch (e) {
    if ((e as { code?: string }).code === "42P01") return { value: fallback, missing: true };
    throw e;
  }
}

/* ------------------------------------------------------------------ dashboard */
export type SourceHealth = {
  id: string; name: string; enabled: boolean; records: number; lastRetrieved: Date | null; outdated: number;
  lastJob: { status: string; finished_at: Date | null; error: string | null } | null; queued: boolean;
  health: "ok" | "stale" | "failed" | "never";
};

export const STALE_DAYS = 60;

export async function sourceHealth(sql: Sql): Promise<SourceHealth[]> {
  const rows = await sql<{
    id: string; name: string; enabled: boolean; records: number; last_retrieved: Date | null; outdated: number;
    job_status: string | null; job_finished: Date | null; job_error: string | null; queued: boolean;
  }[]>`
    select d.id, d.name, d.enabled,
           (select count(*)::int from source_records r where r.source_id = d.id) as records,
           (select max(retrieved_at) from source_records r where r.source_id = d.id) as last_retrieved,
           (select count(*)::int from source_records r where r.source_id = d.id and r.retrieved_at < now() - make_interval(days => ${STALE_DAYS})) as outdated,
           j.status as job_status, j.finished_at as job_finished, j.error as job_error,
           exists (select 1 from ingestion_jobs q where q.source_id = d.id and q.status = 'queued') as queued
    from data_sources d
    left join lateral (select status, finished_at, error from ingestion_jobs j where j.source_id = d.id and j.status <> 'queued'
                       order by created_at desc, id desc limit 1) j on true
    order by d.id`;
  return rows.map((r) => ({
    id: r.id, name: r.name, enabled: r.enabled, records: r.records, lastRetrieved: r.last_retrieved, outdated: r.outdated, queued: r.queued,
    lastJob: r.job_status ? { status: r.job_status, finished_at: r.job_finished, error: r.job_error } : null,
    health: r.job_status === "failed" ? "failed" : !r.records ? "never" : r.outdated > 0 ? "stale" : "ok",
  }));
}

export async function dashboard(sql: Sql) {
  const [[t], cats, sources, jobs] = await Promise.all([
    sql<{ questions: number; approved: number; awaiting: number; accepted_answers: number; entities: number; pending: number }[]>`
      select (select count(*)::int from questions) as questions,
             (select count(*)::int from questions where review_status = 'approved') as approved,
             (select count(*)::int from questions where review_status = 'in_review') as awaiting,
             (select count(*)::int from answers a join questions q on q.id = a.question_id where q.review_status = 'approved') as accepted_answers,
             (select count(*)::int from entities) as entities,
             (select count(*)::int from answer_submissions where review_status = 'open' and validation_status = 'pending') as pending`,
    sql<{ category_id: string; approved: number; total: number }[]>`
      select category_id, count(*) filter (where review_status = 'approved')::int as approved, count(*)::int as total
      from questions group by category_id order by approved desc, category_id`,
    sourceHealth(sql),
    listJobs(sql, 8),
  ]);
  return { totals: t, categories: cats, sources, jobs };
}

export async function listJobs(sql: Sql, limit = 50) {
  return sql<{ id: string; source_id: string | null; job_type: string; status: string; triggered_by: string; started_at: Date | null;
               finished_at: Date | null; stats: Record<string, unknown>; error: string | null; created_at: Date }[]>`
    select id::text, source_id, job_type, status, triggered_by, started_at, finished_at, stats, error, created_at
    from ingestion_jobs order by created_at desc, id desc limit ${limit}`;
}

export type RequestResult = "ok" | "not_found" | "already_queued" | "disabled";

/** Queues a refresh of one source. The scheduled ingestion job (`npm run db:ingest -- --queued`) fulfils it. */
export async function requestIngestion(sql: Sql, sourceId: string, reviewer: string, kind: "full" | "incremental"): Promise<RequestResult> {
  return sql.begin(async (tx) => {
    const [s] = await tx<{ enabled: boolean }[]>`select enabled from data_sources where id = ${sourceId} for update`;
    if (!s) return "not_found";
    if (!s.enabled) return "disabled";
    const [q] = await tx`select 1 from ingestion_jobs where source_id = ${sourceId} and status = 'queued'`;
    if (q) return "already_queued";
    await tx`insert into ingestion_jobs (source_id, job_type, status, triggered_by) values (${sourceId}, ${kind}, 'queued', ${`admin:${reviewer}`.slice(0, 80)})`;
    return "ok";
  });
}

/* ------------------------------------------------------------------ duplicate entities */
export async function linkCandidates(sql: Sql, limit = 100) {
  return orMissing(
    sql<{ id: string; method: string; distance_m: number | null; evidence: Record<string, unknown>; a_name: string; a_ext: string; a_type: string;
          b_name: string; b_ext: string; b_type: string }[]>`
      select l.id::text, l.method, l.distance_m::float as distance_m, l.evidence,
             a.canonical_name as a_name, a.external_id as a_ext, a.entity_type as a_type,
             b.canonical_name as b_name, b.external_id as b_ext, b.entity_type as b_type
      from entity_links l join entities a on a.id = l.entity_a join entities b on b.id = l.entity_b
      where l.status = 'candidate' order by l.created_at, l.id limit ${limit}`,
    [],
  );
}

/** A person's decision on a proposed link: re-runs of the linker never override it. */
export async function decideLink(sql: Sql, id: number, decision: "confirmed" | "rejected", reviewer: string): Promise<"ok" | "not_found"> {
  const r = await sql`update entity_links set status = ${decision}, reviewed_by = ${`admin:${reviewer}`.slice(0, 80)}, reviewed_at = now()
                      where id = ${id} and status = 'candidate' returning id`;
  return r.length ? "ok" : "not_found";
}

/* ------------------------------------------------------------------ questions: edits, aliases, merges, statistics */
/** The file-version hash of a question: its content hash, or the base of the edit currently applied to it. */
async function fileHashOf(tx: Sql, id: string, contentHash: string): Promise<string> {
  const edits = await tx<{ base_hash: string; fields: QuestionEdit }[]>`
    select base_hash, fields from question_edits where question_id = ${id} order by created_at desc, id desc limit 50`;
  return edits.find((e) => editedHash(e.base_hash, e.fields) === contentHash)?.base_hash ?? contentHash;
}

export async function questionExtras(sql: Sql, id: string, contentHash: string) {
  const [q, play, merges, edits] = await Promise.all([
    loadQuestion(sql, id),
    loadPlayCounts(sql, [id]),
    orMissing(sql<{ from_slug: string; into_slug: string; reviewer: string; note: string | null; created_at: Date }[]>`
      select from_slug, into_slug, reviewer, note, created_at from answer_merges where question_id = ${id} order by created_at`, []),
    orMissing(sql<{ base_hash: string; fields: QuestionEdit; reviewer: string; note: string | null; created_at: Date }[]>`
      select base_hash, fields, reviewer, note, created_at from question_edits where question_id = ${id} order by created_at desc, id desc limit 20`, []),
  ]);
  const p = play.get(id) ?? { playersTried: 0, playersCorrect: 0, bySlug: {} };
  const extra = await sql<{ explanation_en: string | null; explanation_fr: string | null; difficulty: string | null }[]>`
    select explanation_en, explanation_fr, to_jsonb(questions) ->> 'difficulty' as difficulty from questions where id = ${id}`;
  return {
    stats: q ? Object.fromEntries(answerRarityStats(q, p).map((s) => [s.id, s])) : {},
    observed: observedDifficulty(p.playersTried, p.playersCorrect),
    play: p,
    merges: merges.value,
    edits: edits.value.map((e) => ({ ...e, current: editedHash(e.base_hash, e.fields) === contentHash })),
    migrationNeeded: merges.missing || edits.missing,
    editable: extra[0] ?? { explanation_en: null, explanation_fr: null, difficulty: null },
  };
}

export type EditResult = "ok" | "not_found" | "stale" | "unchanged" | "invalid";

/** Saves an edit of text, translations or difficulty. The question keeps its review status (the editor is a reviewer). */
export async function editQuestion(sql: Sql, id: string, fields: QuestionEdit, reviewer: string, seenHash: string, note: string): Promise<{ result: EditResult; errors?: string[] }> {
  const errors = checkEdit(fields);
  if (errors.length) return { result: "invalid", errors };
  const out = await sql.begin(async (tx) => {
    const [q] = await tx<Record<string, string | null>[]>`
      select content_hash, review_status::text, prompt_en, prompt_fr, eligibility_en, eligibility_fr, explanation_en, explanation_fr,
             to_jsonb(questions) ->> 'difficulty' as difficulty from questions where id = ${id} for update`;
    if (!q) return "not_found" as const;
    if (q.content_hash !== seenHash) return "stale" as const;
    const clean = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, typeof v === "string" ? v.trim() || null : v])) as QuestionEdit;
    if (EDITABLE_FIELDS.every((k) => !(k in clean) || (clean[k] ?? null) === (q[k] ?? null))) return "unchanged" as const;
    const base = await fileHashOf(tx as unknown as Sql, id, q.content_hash!);
    await tx`insert into question_edits (question_id, base_hash, fields, reviewer, note) values (${id}, ${base}, ${tx.json(clean as never)}, ${reviewer}, ${note || null})`;
    const hash = await applyQuestionEdit(tx, id, base);
    if (q.review_status !== "draft") {
      await tx`insert into question_reviews (question_id, status, reviewer, note, content_hash)
               values (${id}, ${q.review_status}, ${reviewer.slice(0, 40)}, ${`edited${note ? `: ${note}` : ""}`.slice(0, 500)}, ${hash})`;
    }
    return "ok" as const;
  });
  if (out === "ok") invalidateBank();
  return { result: out };
}

export async function addAnswerAlias(sql: Sql, questionId: string, answerSlug: string, alias: string) {
  const r = await sql.begin((tx) => addAlias(tx, questionId, answerSlug, alias.slice(0, 120), "review"));
  if (r === "ok") invalidateBank();
  return r;
}

export type MergeResult = "ok" | "bad_answer" | "same" | "already_merged";

/** Records that `from` is the same thing as `into` and applies it (again on every reseed). */
export async function mergeAnswers(sql: Sql, questionId: string, from: string, into: string, reviewer: string, note: string): Promise<MergeResult> {
  if (from === into) return "same";
  const out = await sql.begin(async (tx) => {
    const found = await tx<{ slug: string }[]>`select slug from answers where question_id = ${questionId} and slug in (${from}, ${into})`;
    if (found.length !== 2) return "bad_answer" as const;
    const ins = await tx`insert into answer_merges (question_id, from_slug, into_slug, reviewer, note)
                         values (${questionId}, ${from}, ${into}, ${reviewer}, ${note || null}) on conflict (question_id, from_slug) do nothing returning id`;
    if (!ins.length) return "already_merged" as const;
    await applyAnswerMerges(tx, questionId);
    return "ok" as const;
  });
  if (out === "ok") invalidateBank();
  return out;
}

/* ------------------------------------------------------------------ unknown-answer queue */
export type QueueView = "open" | "auto" | "reviewed";

export async function listQueue(sql: Sql, view: QueueView, limit = 30) {
  const rows = await sql<{ id: string; question_id: string; prompt_en: string; prompt_fr: string; sample_input: string; normalized_answer: string;
                           submission_count: number; player_count: number; validation_status: string; review_status: string; last_seen_at: Date }[]>`
    select s.id::text, s.question_id, q.prompt_en, q.prompt_fr, s.sample_input, s.normalized_answer, s.submission_count, s.player_count,
           s.validation_status, s.review_status, s.last_seen_at
    from answer_submissions s join questions q on q.id = s.question_id
    where s.review_status = ${view}
    order by ${view === "open" ? sql`s.player_count desc, s.submission_count desc, s.last_seen_at desc` : sql`s.last_seen_at desc`}, s.id
    limit ${limit}`;
  const ids = rows.map((r) => r.id);
  const reviews = ids.length
    ? await sql<{ answer_submission_id: string; reviewer: string; decision: string; confidence: number | null; canonical_answer: string | null;
                  reasoning: string | null; evidence: unknown; created_at: Date }[]>`
        select answer_submission_id::text, reviewer, decision, confidence::float as confidence, canonical_answer, reasoning, evidence, created_at
        from answer_reviews where answer_submission_id = any(${ids}) order by created_at desc, id desc`
    : [];
  const questions = new Map<string, Awaited<ReturnType<typeof loadQuestion>>>();
  for (const qid of new Set(rows.map((r) => r.question_id))) questions.set(qid, await loadQuestion(sql, qid));
  return rows.map((r) => {
    const q = questions.get(r.question_id);
    return {
      ...r,
      reviews: reviews.filter((x) => x.answer_submission_id === r.id),
      nearest: q ? nearestAnswers(q, r.sample_input, 8) : [],
    };
  });
}

export async function queueCounts(sql: Sql) {
  const rows = await sql<{ review_status: QueueView; c: number }[]>`select review_status, count(*)::int as c from answer_submissions group by 1`;
  return Object.fromEntries(rows.map((r) => [r.review_status, r.c])) as Partial<Record<QueueView, number>>;
}

export async function decideSubmission(sql: Sql, id: number, decision: HumanDecision, reviewer: string, opts: { answerSlug?: string; canonical?: string; note?: string }) {
  const r = await decide(sql, id, decision, reviewer, opts);
  if (r === "ok" && decision === "valid") invalidateBank();
  return r;
}

/* ------------------------------------------------------------------ AI */
export type AiView = {
  env: AiConfig; effective: AiConfig; settings: Awaited<ReturnType<typeof loadAiSettings>>; models: string[]; migrationNeeded: boolean;
  month: { requests: number; failures: number; input: number; output: number; cost: number };
  byMonth: { month: string; purpose: string; model: string; requests: number; failures: number; input: number; output: number; cost: number }[];
};

export async function aiView(sql: Sql): Promise<AiView> {
  const env = aiConfig();
  const settings = await loadAiSettings(sql);
  const [[month], byMonth, table] = await Promise.all([
    sql<AiView["month"][]>`
      select count(*)::int as requests, count(*) filter (where not ok)::int as failures, coalesce(sum(input_tokens), 0)::int as input,
             coalesce(sum(output_tokens), 0)::int as output, coalesce(sum(cost_usd), 0)::float as cost
      from ai_usage where created_at >= date_trunc('month', now())`,
    sql<AiView["byMonth"]>`
      select to_char(date_trunc('month', created_at), 'YYYY-MM') as month, purpose, model, count(*)::int as requests,
             count(*) filter (where not ok)::int as failures, sum(input_tokens)::int as input, sum(output_tokens)::int as output, sum(cost_usd)::float as cost
      from ai_usage where created_at >= date_trunc('month', now()) - interval '5 months'
      group by 1, 2, 3 order by 1 desc, 2, 3`,
    sql<{ ok: boolean }[]>`select to_regclass('ai_settings') is not null as ok`,
  ]);
  return { env, effective: withSettings(env, settings), settings, models: MODELS, migrationNeeded: !table[0].ok, month, byMonth };
}

export type AiSettingsInput = { enabled: boolean | null; model: string | null; effort: "low" | "medium" | "high" | null; monthlyBudgetUsd: number | null; maxRequestsPerRun: number | null; minPlayers: number | null };

export async function saveAiSettings(sql: Sql, s: AiSettingsInput, reviewer: string): Promise<"ok" | "bad_model"> {
  if (s.model && !MODELS.includes(s.model)) return "bad_model";
  await sql`insert into ai_settings (id, enabled, model, effort, monthly_budget_usd, max_requests_per_run, min_players, updated_by, updated_at)
            values (true, ${s.enabled}, ${s.model}, ${s.effort}, ${s.monthlyBudgetUsd}, ${s.maxRequestsPerRun}, ${s.minPlayers}, ${`admin:${reviewer}`.slice(0, 80)}, now())
            on conflict (id) do update set enabled = excluded.enabled, model = excluded.model, effort = excluded.effort,
              monthly_budget_usd = excluded.monthly_budget_usd, max_requests_per_run = excluded.max_requests_per_run,
              min_players = excluded.min_players, updated_by = excluded.updated_by, updated_at = now()`;
  return "ok";
}

/** Latest validation decisions (deterministic, entity, AI, human), newest first. */
export async function recentDecisions(sql: Sql, kind: "all" | "ai" | "admin" | "auto", limit = 50) {
  const filter =
    kind === "ai" ? sql`and r.reviewer like 'ai:%'` : kind === "admin" ? sql`and r.reviewer like 'admin:%'` : kind === "auto" ? sql`and r.reviewer in ('deterministic', 'entity-match')` : sql``;
  return sql<{ id: string; reviewer: string; decision: string; confidence: number | null; reasoning: string | null; created_at: Date;
               input: string; question_id: string; entry_status: string }[]>`
    select r.id::text, r.reviewer, r.decision, r.confidence::float as confidence, r.reasoning, r.created_at,
           s.sample_input as input, s.question_id, s.validation_status as entry_status
    from answer_reviews r join answer_submissions s on s.id = r.answer_submission_id
    where true ${filter}
    order by r.created_at desc, r.id desc limit ${limit}`;
}
