/**
 * Asynchronous unknown-answer verification (Montréallion 2.0, step 8). Runs as a worker (`npm run unknown`), never
 * on the request path: the game stays as fast as before and keeps working when the AI provider is down.
 *
 *   harvest  incorrect inputs in `submissions` → `answer_submissions` (one row per question + normalized input; counts,
 *            distinct players). Watermarked: a re-run never counts a submission twice. Spam-like inputs are skipped and
 *            each question's open queue is capped.
 *   verify   for each open, pending entry (most players first):
 *              1. re-run the deterministic stages 1–4 against the current answers;
 *                 • now matches (an alias was added since)   → `duplicate`, closed automatically;
 *                 • entity match                             → alias added (source 'entity'), `entity_match`, closed —
 *                                                              the one automatic acceptance (owner decision 2026-11-30);
 *                 • ambiguous                                → `ambiguous`, closed;
 *              2. otherwise, if enough distinct players typed it, ask the AI referee once per question version. Its
 *                 opinion is stored as an advisory review; the entry stays open for a person.
 *   decide   a person's decision (admin): `valid` adds the input as an alias of the chosen answer (source 'review');
 *            `valid_missing` is recorded and exported for the content workflow; anything else closes the entry.
 *
 * Every decision — deterministic, entity, AI, human — is a row in `answer_reviews`, and the entry keeps the outcome,
 * so the same input is never re-examined until the question changes.
 */
import type { Sql, TransactionSql } from "postgres";
import { normalizeAnswer } from "../game/normalize.ts";
import type { QuestionDef } from "../game/types";
import { validateAnswer } from "../game/validate.ts";
import { entityLookupFor } from "./entity-match.ts";
import type { Gateway } from "./llm";
import { gatherEvidence, referee, refereeInputFor } from "./referee.ts";

type Log = (msg: string) => void;
type Tx = Sql | TransactionSql;

export const HARVEST_DEFAULTS = { batch: 2000, maxOpenPerQuestion: 500 };

/** Inputs never queued: nothing a person or the referee could use, or obvious spam. */
export function queueable(raw: string): boolean {
  const s = raw.trim();
  return s.length >= 2 && s.length <= 120 && /\p{L}/u.test(s) && !/https?:\/\/|www\.|@\S+\.\S+/i.test(s) && !/[\u0000-\u001f\u007f]/.test(s);
}

export async function harvest(sql: Sql, opts: Partial<typeof HARVEST_DEFAULTS> = {}, log: Log = () => {}) {
  const { batch, maxOpenPerQuestion } = { ...HARVEST_DEFAULTS, ...opts };
  const stats = { scanned: 0, queued: 0, newEntries: 0, skipped: 0, capped: 0 };
  for (;;) {
    const done = await sql.begin(async (tx) => {
      await tx`insert into worker_state (name) values ('harvest') on conflict do nothing`;
      const [{ last_id }] = await tx<{ last_id: string }[]>`select last_id::text from worker_state where name = 'harvest' for update`;
      const subs = await tx<{ id: string; question_id: string; input: string; player_id: string }[]>`
        select sub.id::text, sub.question_id, sub.input, s.player_id from submissions sub join sessions s on s.id = sub.session_id
        where sub.id > ${last_id} and sub.status = 'incorrect' order by sub.id limit ${batch}`;
      if (subs.length === 0) return true;
      stats.scanned += subs.length;
      const groups = new Map<string, { questionId: string; key: string; sample: string; players: Set<string>; n: number }>();
      for (const s of subs) {
        const key = normalizeAnswer(s.input);
        if (!key || !queueable(s.input)) {
          stats.skipped++;
          continue;
        }
        const id = `${s.question_id}\u0000${key}`;
        const g = groups.get(id) ?? { questionId: s.question_id, key, sample: s.input.trim().slice(0, 120), players: new Set<string>(), n: 0 };
        g.n++;
        g.players.add(s.player_id);
        groups.set(id, g);
      }
      const open = new Map<string, number>();
      for (const g of groups.values()) {
        const [existing] = await tx<{ id: string }[]>`select id::text from answer_submissions where question_id = ${g.questionId} and normalized_answer = ${g.key}`;
        let entryId = existing?.id;
        if (!entryId) {
          if (!open.has(g.questionId)) {
            const [c] = await tx<{ n: number }[]>`select count(*)::int as n from answer_submissions where question_id = ${g.questionId} and review_status = 'open'`;
            open.set(g.questionId, c.n);
          }
          if (open.get(g.questionId)! >= maxOpenPerQuestion) {
            stats.capped += g.n;
            continue;
          }
          const [ins] = await tx<{ id: string }[]>`
            insert into answer_submissions (question_id, normalized_answer, sample_input, first_player_id, submission_count)
            values (${g.questionId}, ${g.key}, ${g.sample}, ${[...g.players][0]}, ${g.n}) returning id::text`;
          entryId = ins.id;
          open.set(g.questionId, open.get(g.questionId)! + 1);
          stats.newEntries++;
        } else {
          await tx`update answer_submissions set submission_count = submission_count + ${g.n}, last_seen_at = now() where id = ${entryId}`;
        }
        const rows = [...g.players].map((p) => ({ answer_submission_id: entryId, player_id: p }));
        const added = await tx`insert into answer_submission_players ${tx(rows, "answer_submission_id", "player_id")} on conflict do nothing returning player_id`;
        if (added.length) await tx`update answer_submissions set player_count = player_count + ${added.length} where id = ${entryId}`;
        stats.queued += g.n;
      }
      await tx`update worker_state set last_id = ${subs[subs.length - 1].id}, updated_at = now() where name = 'harvest'`;
      return subs.length < batch;
    });
    if (done) break;
  }
  log(`harvest: ${stats.scanned} incorrect submissions scanned, ${stats.queued} queued (${stats.newEntries} new inputs), ${stats.skipped} skipped, ${stats.capped} over the per-question cap`);
  return stats;
}

/** One question as the game sees it (current answers and every alias, appeals and reviews included). */
export async function loadQuestion(sql: Sql, id: string): Promise<(QuestionDef & { contentHash: string }) | null> {
  const [q] = await sql`select id, category_id, scope, prompt_en, prompt_fr, eligibility_en, eligibility_fr, verification, review_status,
                               ambiguous_keys, content_hash, to_jsonb(questions) ->> 'answer_type' as answer_type from questions where id = ${id}`;
  if (!q) return null;
  const [answers, aliases, sources] = await Promise.all([
    sql`select id, slug, label_en, label_fr, est_weight, refs from answers where question_id = ${id} order by id`,
    sql`select answer_id, alias from answer_aliases where question_id = ${id} and not is_label order by id`,
    sql`select s.title, s.url, s.license, s.retrieved::text as retrieved from question_sources qs join sources s on s.id = qs.source_id where qs.question_id = ${id}`,
  ]);
  return {
    id: q.id, category: q.category_id, scope: q.scope, prompt: { en: q.prompt_en, fr: q.prompt_fr }, eligibility: { en: q.eligibility_en, fr: q.eligibility_fr },
    verification: q.verification, reviewStatus: q.review_status, ambiguous: q.ambiguous_keys, contentHash: q.content_hash,
    sources: sources.map((s) => ({ title: s.title, url: s.url, license: s.license, retrieved: s.retrieved })),
    ...(q.answer_type ? { answerType: q.answer_type } : {}),
    answers: answers.map((a) => ({
      id: a.slug, en: a.label_en, ...(a.label_fr ? { fr: a.label_fr } : {}), est: a.est_weight, refs: a.refs,
      aliases: aliases.filter((x) => Number(x.answer_id) === Number(a.id)).map((x) => x.alias as string),
    })),
  } as QuestionDef & { contentHash: string };
}

export type AliasResult = "ok" | "empty_key" | "ambiguous_key" | "key_taken" | "bad_answer";

/** Adds an input as an alias of one answer, refusing anything that could make matching ambiguous (same rules as appeals). */
export async function addAlias(tx: Tx, questionId: string, answerSlug: string, input: string, source: "review" | "entity"): Promise<AliasResult> {
  const key = normalizeAnswer(input);
  if (!key) return "empty_key";
  const [q] = await tx<{ ambiguous_keys: string[] }[]>`select ambiguous_keys from questions where id = ${questionId}`;
  if (q?.ambiguous_keys.includes(key)) return "ambiguous_key";
  const [ans] = await tx<{ id: string }[]>`select id::text from answers where question_id = ${questionId} and slug = ${answerSlug}`;
  if (!ans) return "bad_answer";
  const taken = await tx`select 1 from answer_aliases where question_id = ${questionId} and normalized_key = ${key}`;
  if (taken.length) return "key_taken";
  await tx`insert into answer_aliases (answer_id, question_id, alias, normalized_key, is_label, source)
           values (${ans.id}, ${questionId}, ${input.trim().slice(0, 120)}, ${key}, false, ${source})`;
  return "ok";
}

async function review(tx: Tx, entryId: string, reviewer: string, decision: string, extra: { confidence?: number | null; canonical?: string | null; reasoning?: string; evidence?: unknown } = {}) {
  await tx`insert into answer_reviews (answer_submission_id, reviewer, decision, confidence, canonical_answer, reasoning, evidence)
           values (${entryId}, ${reviewer.slice(0, 80)}, ${decision}, ${extra.confidence ?? null}, ${extra.canonical ?? null},
                   ${(extra.reasoning ?? "").slice(0, 4000) || null}, ${tx.json((extra.evidence ?? []) as never)})`;
}

const answerDbId = async (tx: Tx, questionId: string, slug: string) =>
  (await tx<{ id: string }[]>`select id::text from answers where question_id = ${questionId} and slug = ${slug}`)[0]?.id ?? null;

export type VerifyOptions = { limit?: number; gateway?: Gateway | null; minPlayersForAi?: number; /** only these questions (e.g. re-check one question) */ questionIds?: string[] };

export async function verify(sql: Sql, opts: VerifyOptions = {}, log: Log = () => {}) {
  const { limit = 200, gateway = null, minPlayersForAi = 2, questionIds = null } = opts;
  const stats = { examined: 0, duplicate: 0, entity_match: 0, ambiguous: 0, ai_reviewed: 0, ai_skipped: 0, pending: 0 };
  const entries = await sql<{ id: string; question_id: string; sample_input: string; player_count: number; ai_reviewed_for: string | null }[]>`
    select s.id::text, s.question_id, s.sample_input, s.player_count, s.ai_reviewed_for
    from answer_submissions s join questions q on q.id = s.question_id
    where s.review_status = 'open' and s.validation_status = 'pending' and q.review_status = 'approved'
      and (${questionIds}::text[] is null or s.question_id = any(${questionIds}))
    order by s.player_count desc, s.submission_count desc, s.last_seen_at desc limit ${limit}`;
  const questions = new Map<string, Awaited<ReturnType<typeof loadQuestion>>>();
  for (const e of entries) {
    stats.examined++;
    if (!questions.has(e.question_id)) questions.set(e.question_id, await loadQuestion(sql, e.question_id));
    const q = questions.get(e.question_id);
    if (!q) continue;
    const v = await validateAnswer(q, e.sample_input, entityLookupFor(sql, q.id));

    if (v.outcome === "accepted" && v.stage !== "entity") {
      await sql.begin(async (tx) => {
        await tx`update answer_submissions set validation_status = 'duplicate', review_status = 'auto', answer_id = ${await answerDbId(tx, q.id, v.answerId)} where id = ${e.id}`;
        await review(tx, e.id, "deterministic", "duplicate", { confidence: 1, canonical: v.answerId, reasoning: `now matches answer ${v.answerId} (${v.stage})` });
      });
      stats.duplicate++;
    } else if (v.outcome === "accepted") {
      await sql.begin(async (tx) => {
        const added = await addAlias(tx, q.id, v.answerId, e.sample_input, "entity");
        await tx`update answer_submissions set validation_status = 'entity_match', review_status = 'auto', answer_id = ${await answerDbId(tx, q.id, v.answerId)} where id = ${e.id}`;
        await review(tx, e.id, "entity-match", "valid", { confidence: 1, canonical: v.answerId, reasoning: `known name of the entity behind answer ${v.answerId}; alias ${added === "ok" ? "added" : `not added (${added})`}` });
      });
      // Make the new alias visible to this run's later entries.
      questions.delete(q.id);
      stats.entity_match++;
    } else if (v.outcome === "ambiguous") {
      await sql.begin(async (tx) => {
        await tx`update answer_submissions set validation_status = 'ambiguous', review_status = 'auto' where id = ${e.id}`;
        await review(tx, e.id, "deterministic", "ambiguous", { reasoning: `ambiguous at the ${v.stage} stage` });
      });
      stats.ambiguous++;
    } else if (gateway && e.player_count >= minPlayersForAi && e.ai_reviewed_for !== q.contentHash) {
      const d = await referee(gateway, refereeInputFor(q, e.sample_input, await gatherEvidence(sql, e.sample_input)));
      if (d) {
        await sql.begin(async (tx) => {
          await review(tx, e.id, `ai:${d.model}`, d.decision, {
            confidence: d.confidence, canonical: d.canonicalAnswer, reasoning: d.reasoning,
            evidence: { sources: d.sources, notes: d.notes, matchedAnswerId: d.matchedAnswerId, modelVerdict: d.modelVerdict, modelAccepted: d.modelAccepted },
          });
          await tx`update answer_submissions set ai_reviewed_for = ${q.contentHash} where id = ${e.id}`;
        });
        stats.ai_reviewed++;
      } else stats.ai_skipped++;
      stats.pending++;
    } else stats.pending++;
  }
  log(`verify: ${stats.examined} examined — ${stats.duplicate} now match, ${stats.entity_match} entity matches (aliases added), ${stats.ambiguous} ambiguous, ` +
      `${stats.ai_reviewed} AI pre-screened (${stats.ai_skipped} not sent), ${stats.pending} left for review`);
  return stats;
}

export type HumanDecision = "valid" | "valid_missing" | "incorrect" | "duplicate" | "ambiguous" | "outdated";
export type DecideResult = "ok" | "not_found" | "not_open" | "need_answer" | "need_name" | AliasResult;

/** A person's decision on a queued input. Only `valid` changes what the game accepts (an alias, effective for future players). */
export async function decide(sql: Sql, entryId: number, decision: HumanDecision, reviewer: string, opts: { answerSlug?: string; canonical?: string; note?: string } = {}): Promise<DecideResult> {
  return sql.begin(async (tx) => {
    const [e] = await tx<{ question_id: string; sample_input: string; review_status: string }[]>`
      select question_id, sample_input, review_status from answer_submissions where id = ${entryId} for update`;
    if (!e) return "not_found";
    if (e.review_status === "reviewed") return "not_open";
    let answerId: string | null = null;
    if (decision === "valid") {
      if (!opts.answerSlug) return "need_answer";
      const r = await addAlias(tx, e.question_id, opts.answerSlug, e.sample_input, "review");
      if (r !== "ok") return r;
      answerId = await answerDbId(tx, e.question_id, opts.answerSlug);
    }
    if (decision === "valid_missing" && !opts.canonical?.trim()) return "need_name";
    await tx`update answer_submissions set validation_status = ${decision === "valid" ? "accepted" : decision}, review_status = 'reviewed',
             answer_id = coalesce(${answerId}, answer_id) where id = ${entryId}`;
    await review(tx, String(entryId), `admin:${reviewer}`, decision, {
      confidence: 1, canonical: opts.canonical?.trim() || opts.answerSlug || null, reasoning: opts.note ?? "",
    });
    return "ok";
  });
}

/** Accepted "valid but missing" answers, for the content workflow (`etl/review/missing-answers.json`). */
export async function missingAnswers(sql: Sql) {
  return sql<{ question_id: string; input: string; canonical: string; reviewer: string; note: string | null; players: number; date: string }[]>`
    select s.question_id, s.sample_input as input, r.canonical_answer as canonical, r.reviewer, r.reasoning as note, s.player_count as players,
           r.created_at::date::text as date
    from answer_submissions s
    join lateral (select * from answer_reviews r where r.answer_submission_id = s.id and r.reviewer like 'admin:%' order by r.created_at desc limit 1) r on true
    where s.validation_status = 'valid_missing' order by s.question_id, s.player_count desc`;
}
