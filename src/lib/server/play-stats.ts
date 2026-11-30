/**
 * Player-based rarity and observed difficulty from gameplay (Montréallion 2.0, step 9). Aggregates only: distinct
 * player counts per question and answer, never who played what. Read on demand (admin, `npm run db:stats`); nothing
 * here runs on the request path.
 */
import type { Sql } from "postgres";
import { difficultyGap, observedDifficulty, type Difficulty, type ObservedDifficulty } from "../game/difficulty.ts";
import type { QuestionPlayCounts } from "../game/scoring";

/** Distinct-player counts per question (and per answer) from `submissions`; questions nobody played are absent. */
export async function loadPlayCounts(sql: Sql, questionIds: string[] | null = null): Promise<Map<string, QuestionPlayCounts>> {
  const [tried, answers] = await Promise.all([
    sql<{ question_id: string; tried: number; correct: number }[]>`
      select sub.question_id, count(distinct s.player_id)::int as tried,
             count(distinct s.player_id) filter (where sub.status = 'correct')::int as correct
      from submissions sub join sessions s on s.id = sub.session_id
      where (${questionIds}::text[] is null or sub.question_id = any(${questionIds}))
      group by sub.question_id`,
    // answer_stats.players is maintained per submission as distinct players per answer.
    sql<{ question_id: string; slug: string; players: number }[]>`
      select st.question_id, a.slug, st.players from answer_stats st join answers a on a.id = st.answer_id
      where st.players > 0 and (${questionIds}::text[] is null or st.question_id = any(${questionIds}))`,
  ]);
  const out = new Map<string, QuestionPlayCounts>();
  for (const r of tried) out.set(r.question_id, { playersTried: r.tried, playersCorrect: r.correct, bySlug: {} });
  for (const r of answers) {
    const q = out.get(r.question_id);
    if (q) q.bySlug[r.slug] = r.players;
  }
  return out;
}

export type DifficultyRow = { questionId: string; editorial: Difficulty | null; observed: ObservedDifficulty; gap: number | null };

/** Editorial vs observed difficulty for every approved question that has been played. */
export async function difficultyReport(sql: Sql): Promise<DifficultyRow[]> {
  const qs = await sql<{ id: string; difficulty: Difficulty | null }[]>`
    select id, to_jsonb(questions) ->> 'difficulty' as difficulty from questions where review_status = 'approved' order by id`;
  const play = await loadPlayCounts(sql);
  return qs.flatMap((q) => {
    const p = play.get(q.id);
    if (!p) return [];
    const observed = observedDifficulty(p.playersTried, p.playersCorrect);
    return [{ questionId: q.id, editorial: q.difficulty, observed, gap: difficultyGap(q.difficulty, observed.level) }];
  });
}
