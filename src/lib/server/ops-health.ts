/**
 * Operations health check (Montréallion 2.0 step 12). Read-only: it never writes to the database.
 *
 *   npm run ops:check [-- --markdown <file>]      (scripts/ops-check.ts)
 *
 * `collect` reads a snapshot of the things that need a person's attention; `assess` turns it into findings:
 *   error → the scheduled workflow fails, so GitHub notifies the repository owner;
 *   warn  → shown in the report, the run still passes;
 *   info  → context only.
 * Tables created by a migration that isn't applied yet are reported as "migration pending", never as a crash.
 */
import type { Sql } from "postgres";
import { effectiveAiConfig } from "./llm.ts";

export const THRESHOLDS = {
  /** A source not refreshed for this long is stale (same as the admin console). */
  staleDays: 60,
  /** Failed ingestion jobs this recent are reported. */
  failedJobDays: 7,
  /** An admin's refresh request waiting longer than this means the scheduled job isn't running. */
  queuedRequestDays: 2,
  /** Wrong answers older than this that the unknown-answer worker hasn't read mean the worker isn't running. */
  workerLagDays: 2,
  /** Unknown answers waiting for a person longer than this. */
  openQueueDays: 14,
  /** AI spend at or above this share of the monthly budget is a warning (at 100% the gateway stops itself). */
  aiBudgetWarn: 0.8,
  /** A category with fewer approved questions than this share of the average is under-represented. */
  categoryShare: 0.5,
};

type Maybe<T> = T | "missing";

export type OpsSnapshot = {
  at: Date;
  migrations: { applied: string[]; files: string[] };
  questions: { approved: number; inReview: number; byCategory: { category: string; approved: number }[] };
  sources: Maybe<{ id: string; enabled: boolean; records: number; lastRetrieved: Date | null; lastJobStatus: string | null }[]>;
  failedJobs: Maybe<{ source: string | null; finishedAt: Date | null; error: string | null }[]>;
  queuedRequests: Maybe<{ source: string | null; createdAt: Date }[]>;
  queue: Maybe<{ open: number; oldestOpen: Date | null }>;
  workerLag: Maybe<{ unread: number; oldest: Date | null }>;
  outdatedAnswers: Maybe<number>;
  ai: Maybe<{ enabled: boolean; hasKey: boolean; spentUsd: number; budgetUsd: number; requests: number; failures: number }>;
};

export type Finding = { level: "error" | "warn" | "info"; area: string; message: string };

/** Undefined table (42P01) or column (42703): the migration that creates it isn't applied yet. */
async function orMissing<T>(p: () => Promise<T>): Promise<Maybe<T>> {
  try {
    return await p();
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "42P01" || code === "42703") return "missing";
    throw e;
  }
}

export async function collect(sql: Sql, migrationFiles: string[], env: Record<string, string | undefined> = process.env, now = new Date()): Promise<OpsSnapshot> {
  const T = THRESHOLDS;
  const applied = await orMissing(async () => (await sql<{ name: string }[]>`select name from app_migrations order by name`).map((r) => r.name));
  const [totals] = await sql<{ approved: number; in_review: number }[]>`
    select count(*) filter (where review_status = 'approved')::int as approved, count(*) filter (where review_status = 'in_review')::int as in_review
    from questions`;
  const byCategory = await sql<{ category: string; approved: number }[]>`
    select c.id as category, count(q.id) filter (where q.review_status = 'approved')::int as approved
    from categories c left join questions q on q.category_id = c.id group by c.id order by c.id`;

  const sources = await orMissing(async () =>
    (
      await sql<{ id: string; enabled: boolean; records: number; last_retrieved: Date | null; job_status: string | null }[]>`
        select d.id, d.enabled,
               (select count(*)::int from source_records r where r.source_id = d.id) as records,
               (select max(retrieved_at) from source_records r where r.source_id = d.id) as last_retrieved,
               (select status from ingestion_jobs j where j.source_id = d.id and j.status <> 'queued' order by created_at desc, id desc limit 1) as job_status
        from data_sources d order by d.id`
    ).map((r) => ({ id: r.id, enabled: r.enabled, records: r.records, lastRetrieved: r.last_retrieved, lastJobStatus: r.job_status })),
  );
  const failedJobs = await orMissing(async () =>
    (
      await sql<{ source_id: string | null; finished_at: Date | null; error: string | null }[]>`
        select source_id, finished_at, error from ingestion_jobs
        where status = 'failed' and created_at > now() - make_interval(days => ${T.failedJobDays}) order by created_at desc limit 20`
    ).map((r) => ({ source: r.source_id, finishedAt: r.finished_at, error: r.error })),
  );
  const queuedRequests = await orMissing(async () =>
    (await sql<{ source_id: string | null; created_at: Date }[]>`select source_id, created_at from ingestion_jobs where status = 'queued' order by created_at`).map((r) => ({
      source: r.source_id,
      createdAt: r.created_at,
    })),
  );
  const queue = await orMissing(async () => {
    const [r] = await sql<{ open: number; oldest: Date | null }[]>`
      select count(*)::int as open, min(created_at) as oldest from answer_submissions where review_status = 'open'`;
    return { open: r.open, oldestOpen: r.oldest };
  });
  const workerLag = await orMissing(async () => {
    const [r] = await sql<{ unread: number; oldest: Date | null }[]>`
      select count(*)::int as unread, min(sub.created_at) as oldest from submissions sub
      where sub.status = 'incorrect' and sub.id > coalesce((select last_id from worker_state where name = 'harvest'), 0)
        and sub.created_at < now() - make_interval(days => ${T.workerLagDays})`;
    return { unread: r.unread, oldest: r.oldest };
  });
  // Answers of approved questions whose every linked source record is older than the stale threshold.
  const outdatedAnswers = await orMissing(async () => {
    const [r] = await sql<{ n: number }[]>`
      select count(*)::int as n from answers a join questions q on q.id = a.question_id
      where q.review_status = 'approved' and cardinality(a.refs) > 0
        and exists (select 1 from source_records r where r.external_id = any (a.refs))
        and not exists (select 1 from source_records r where r.external_id = any (a.refs)
                        and r.retrieved_at >= now() - make_interval(days => ${T.staleDays}))`;
    return r.n;
  });
  const ai = await orMissing(async () => {
    const cfg = await effectiveAiConfig(sql, env);
    const [r] = await sql<{ spent: number; requests: number; failures: number }[]>`
      select coalesce(sum(cost_usd), 0)::float as spent, count(*)::int as requests, count(*) filter (where not ok)::int as failures
      from ai_usage where created_at >= date_trunc('month', now())`;
    return { enabled: cfg.enabled, hasKey: cfg.hasKey, spentUsd: r.spent, budgetUsd: cfg.monthlyBudgetUsd, requests: r.requests, failures: r.failures };
  });

  return {
    at: now,
    migrations: { applied: applied === "missing" ? [] : applied, files: [...migrationFiles].sort() },
    questions: { approved: totals.approved, inReview: totals.in_review, byCategory },
    sources,
    failedJobs,
    queuedRequests,
    queue,
    workerLag,
    outdatedAnswers,
    ai,
  };
}

const DAY = 86_400_000;
const days = (from: Date, to: Date) => Math.floor((to.getTime() - from.getTime()) / DAY);

export function assess(s: OpsSnapshot): Finding[] {
  const T = THRESHOLDS;
  const out: Finding[] = [];
  const add = (level: Finding["level"], area: string, message: string) => out.push({ level, area, message });

  const pending = s.migrations.files.filter((f) => !s.migrations.applied.includes(f));
  if (pending.length) add("warn", "schema", `${pending.length} migration(s) not applied: ${pending.join(", ")}. Run db:migrate deliberately (never automatic).`);
  const unknown = s.migrations.applied.filter((f) => !s.migrations.files.includes(f));
  if (unknown.length) add("warn", "schema", `Applied migration(s) missing from the repository: ${unknown.join(", ")}.`);

  if (s.questions.approved < 7) add("error", "questions", `Only ${s.questions.approved} approved questions: a game needs 7.`);
  else add("info", "questions", `${s.questions.approved} approved, ${s.questions.inReview} awaiting review.`);
  const cats = s.questions.byCategory;
  if (cats.length) {
    const avg = cats.reduce((n, c) => n + c.approved, 0) / cats.length;
    for (const c of cats) if (c.approved < avg * T.categoryShare) add("warn", "balance", `Category "${c.category}" has ${c.approved} approved questions (average ${Math.round(avg)}).`);
  }

  if (s.sources === "missing") add("warn", "sources", "Knowledge-engine tables are missing (migration pending).");
  else {
    for (const src of s.sources.filter((x) => x.enabled)) {
      if (!src.records) add("info", "sources", `${src.id}: never loaded.`);
      else if (src.lastRetrieved && days(src.lastRetrieved, s.at) > T.staleDays) add("warn", "sources", `${src.id}: last retrieved ${days(src.lastRetrieved, s.at)} days ago.`);
      if (src.lastJobStatus === "failed") add("error", "sources", `${src.id}: the latest ingestion job failed.`);
    }
  }
  if (s.failedJobs !== "missing" && s.failedJobs.length)
    add("warn", "ingestion", `${s.failedJobs.length} failed ingestion job(s) in ${T.failedJobDays} days; latest: ${s.failedJobs[0].source ?? "?"}: ${(s.failedJobs[0].error ?? "").slice(0, 160)}`);
  if (s.queuedRequests !== "missing") {
    const late = s.queuedRequests.filter((q) => days(q.createdAt, s.at) >= T.queuedRequestDays);
    if (late.length) add("error", "ingestion", `${late.length} refresh request(s) waiting ${T.queuedRequestDays}+ days (${late.map((q) => q.source).join(", ")}): the daily job isn't fulfilling them.`);
  }

  if (s.workerLag === "missing") add("warn", "unknown answers", "Worker tables are missing (migration pending).");
  else if (s.workerLag.unread > 0) add("error", "unknown answers", `${s.workerLag.unread} wrong answers older than ${T.workerLagDays} days were never read by the worker: it isn't running.`);
  if (s.queue !== "missing") {
    if (s.queue.open && s.queue.oldestOpen && days(s.queue.oldestOpen, s.at) > T.openQueueDays)
      add("warn", "unknown answers", `${s.queue.open} input(s) await review; the oldest for ${days(s.queue.oldestOpen, s.at)} days.`);
    else add("info", "unknown answers", `${s.queue.open} input(s) await review.`);
  }
  if (s.outdatedAnswers !== "missing" && s.outdatedAnswers > 0)
    add("warn", "freshness", `${s.outdatedAnswers} answer(s) of approved questions rely only on source records older than ${T.staleDays} days.`);

  if (s.ai !== "missing") {
    const { spentUsd, budgetUsd, requests, failures } = s.ai;
    const msg = `AI ${s.ai.enabled ? "on" : s.ai.hasKey ? "off" : "off (no key)"}: $${spentUsd.toFixed(2)} of $${budgetUsd.toFixed(2)} this month, ${requests} request(s), ${failures} failed.`;
    if (budgetUsd > 0 && spentUsd >= budgetUsd * T.aiBudgetWarn) add("warn", "ai", msg);
    else if (requests >= 5 && failures / requests > 0.5) add("warn", "ai", `${msg} Most requests failed.`);
    else add("info", "ai", msg);
  }
  return out;
}

export function report(findings: Finding[], s: OpsSnapshot): string {
  const icon = { error: "❌", warn: "⚠️", info: "ℹ️" } as const;
  const errors = findings.filter((f) => f.level === "error").length;
  const warns = findings.filter((f) => f.level === "warn").length;
  const lines = [
    `## Montréallion operations check — ${s.at.toISOString().slice(0, 16).replace("T", " ")} UTC`,
    "",
    errors ? `**${errors} problem(s) need attention**${warns ? `, ${warns} warning(s)` : ""}.` : warns ? `No problems, ${warns} warning(s).` : "All clear.",
    "",
    ...(["error", "warn", "info"] as const).flatMap((l) => findings.filter((f) => f.level === l).map((f) => `- ${icon[l]} **${f.area}**: ${f.message}`)),
  ];
  return lines.join("\n") + "\n";
}
