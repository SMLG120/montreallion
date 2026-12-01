/**
 * Console decisions that change question content (Montréallion 2.0, step 10), applied both by the admin console and
 * by `db:seed` after it rewrites a question from its file — so they survive reseeding.
 *
 *   • question edits: prompt / eligibility / explanation (EN and FR) and difficulty. Pinned to the file content hash
 *     they were made against; when the file changes, the file wins and the edit stops applying (shown as outdated).
 *   • answer merges: answer B is the same thing as answer A. B's names become aliases of A, its history (submissions,
 *     per-player records, queue entries, appeals) moves to A, distinct-player counts are recomputed, and B is removed.
 *
 * No `server-only` import: `scripts/db.ts` uses this under Node's type stripping.
 */
import { createHash } from "node:crypto";
import type { Sql, TransactionSql } from "postgres";

type Tx = Sql | TransactionSql;

export const EDITABLE_FIELDS = ["prompt_en", "prompt_fr", "eligibility_en", "eligibility_fr", "explanation_en", "explanation_fr", "difficulty"] as const;
export type EditableField = (typeof EDITABLE_FIELDS)[number];
export type QuestionEdit = Partial<Record<EditableField, string | null>>;

const LIMITS: Record<EditableField, [number, number]> = {
  prompt_en: [5, 300], prompt_fr: [5, 300], eligibility_en: [5, 600], eligibility_fr: [5, 600],
  explanation_en: [0, 1000], explanation_fr: [0, 1000], difficulty: [0, 10],
};

/** Problems with an edit; an empty list means it may be saved. */
export function checkEdit(fields: QuestionEdit): string[] {
  const errors: string[] = [];
  for (const [k, v] of Object.entries(fields)) {
    if (!(EDITABLE_FIELDS as readonly string[]).includes(k)) errors.push(`${k}: not editable`);
    else if (k === "difficulty") {
      if (v !== null && !["easy", "medium", "hard"].includes(String(v))) errors.push("difficulty: easy, medium or hard");
    } else if (v === null) {
      if (!k.startsWith("explanation")) errors.push(`${k}: required`);
    } else {
      const [min, max] = LIMITS[k as EditableField];
      const s = String(v).trim();
      if (s.length < min || s.length > max) errors.push(`${k}: ${min}–${max} characters`);
      if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(s)) errors.push(`${k}: control characters`);
    }
  }
  if (!!fields.explanation_en !== !!fields.explanation_fr && ("explanation_en" in fields || "explanation_fr" in fields)) {
    errors.push("explanation: give both languages, or neither");
  }
  return errors;
}

/** Content hash of a file version with an edit applied: deterministic, so the seed and the console agree. */
export function editedHash(baseHash: string, fields: QuestionEdit): string {
  const stable = Object.keys(fields).sort().map((k) => [k, fields[k as EditableField] ?? null]);
  return createHash("sha256").update(`${baseHash}|${JSON.stringify(stable)}`).digest("hex").slice(0, 16);
}

/** The latest edit made against this file version, if any. */
export async function currentEdit(tx: Tx, questionId: string, fileHash: string) {
  const [e] = await tx<{ id: string; fields: QuestionEdit; reviewer: string; created_at: Date }[]>`
    select id::text, fields, reviewer, created_at from question_edits where question_id = ${questionId} and base_hash = ${fileHash}
    order by created_at desc, id desc limit 1`;
  return e ?? null;
}

/** Applies the current edit to the stored question; returns the effective content hash. */
export async function applyQuestionEdit(tx: Tx, questionId: string, fileHash: string): Promise<string> {
  const e = await currentEdit(tx, questionId, fileHash);
  if (!e) return fileHash;
  const f = e.fields;
  const has = (k: EditableField) => Object.prototype.hasOwnProperty.call(f, k);
  const hash = editedHash(fileHash, f);
  await tx`update questions set
             prompt_en = ${has("prompt_en") ? f.prompt_en! : tx`prompt_en`}, prompt_fr = ${has("prompt_fr") ? f.prompt_fr! : tx`prompt_fr`},
             eligibility_en = ${has("eligibility_en") ? f.eligibility_en! : tx`eligibility_en`}, eligibility_fr = ${has("eligibility_fr") ? f.eligibility_fr! : tx`eligibility_fr`},
             explanation_en = ${has("explanation_en") ? (f.explanation_en ?? null) : tx`explanation_en`},
             explanation_fr = ${has("explanation_fr") ? (f.explanation_fr ?? null) : tx`explanation_fr`},
             difficulty = ${has("difficulty") ? (f.difficulty ?? null) : tx`difficulty`},
             content_hash = ${hash}, updated_at = now()
           where id = ${questionId}`;
  return hash;
}

/** Applies every merge recorded for the question (oldest first; chains like B→A, A→C work). Returns merges applied. */
export async function applyAnswerMerges(tx: Tx, questionId: string): Promise<number> {
  const merges = await tx<{ from_slug: string; into_slug: string }[]>`
    select from_slug, into_slug from answer_merges where question_id = ${questionId} order by created_at, id`;
  let applied = 0;
  for (const m of merges) {
    const rows = await tx<{ id: string; slug: string }[]>`
      select id::text, slug from answers where question_id = ${questionId} and slug in (${m.from_slug}, ${m.into_slug})`;
    const from = rows.find((r) => r.slug === m.from_slug)?.id;
    const into = rows.find((r) => r.slug === m.into_slug)?.id;
    if (!from || !into) continue;
    await tx`update answer_aliases set answer_id = ${into}, is_label = false, source = 'merge' where answer_id = ${from}`;
    await tx`update submissions set answer_id = ${into} where answer_id = ${from}`;
    await tx`update answer_submissions set answer_id = ${into} where answer_id = ${from}`;
    await tx`update appeals set alias_answer_id = ${into} where alias_answer_id = ${from}`;
    await tx`insert into answer_players (answer_id, player_id, first_at) select ${into}, player_id, first_at from answer_players where answer_id = ${from}
             on conflict (answer_id, player_id) do update set first_at = least(answer_players.first_at, excluded.first_at)`;
    const [c] = await tx<{ n: number }[]>`select coalesce(sum(correct_count), 0)::int as n from answer_stats where answer_id in (${from}, ${into})`;
    await tx`delete from answer_stats where answer_id = ${from}`;
    if (c.n > 0) {
      await tx`insert into answer_stats (answer_id, question_id, correct_count, players)
               values (${into}, ${questionId}, ${c.n}, (select count(*)::int from answer_players where answer_id = ${into}))
               on conflict (answer_id) do update set correct_count = excluded.correct_count, players = excluded.players, updated_at = now()`;
    }
    await tx`delete from answers where id = ${from}`;
    applied++;
  }
  return applied;
}
