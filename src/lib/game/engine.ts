import "server-only";
import { randomUUID } from "node:crypto";
import { getBank, toPublic, type Bank } from "./bank";
import { DAILY_FRESH_DAYS, dailyQuestions, dateKey, type Difficulty, freshness, pickQuestions, QUESTIONS_PER_GAME } from "./daily";
import { checkAnswer, matchAnswer } from "./match";
import { normalizeAnswer } from "./normalize";
import { MIN_SAMPLE, rarityTable, tierFor, type Rarity, type RarityBasis } from "./scoring";
import { defaultStore, type DailyChallenge, type DayCounts, type FrozenScores, type SessionStore } from "./store";
import type { CategoryId, Localized, PublicQuestion, QuestionDef, Tier } from "./types";
import type { EntityLookup } from "./validate";
import { entityMatch } from "../server/entity-match";
import { getSql } from "../server/db";

export const ANSWER_MS = 25_000;
/** Network grace so a submit sent at 0.0s is not rejected by latency. */
export const GRACE_MS = 1_500;
/** A pre-check made before the deadline may still be confirmed this long after the check (bounded, small). */
export const CONFIRM_GRACE_MS = 6_000;
/** Distinct double-checks per question: bounds how many guesses can be tested before committing. */
export const MAX_CHECKS = 3;
/**
 * Unlimited looks at the player's last N sessions (dailies included): the most recently seen questions are left out
 * while enough others remain (see `freshness`), and questions seen before weigh less than never-seen ones.
 */
export const RECENT_SESSIONS = 40;
/** Weight of a question the player has already seen (older than the excluded window), vs 1 for a new one. */
export const SEEN_WEIGHT = 0.35;
/** Weight of a question with too few players for observed rarity, vs 1: new questions get played and measured sooner. */
export const EXPLORE_WEIGHT = 1.5;
/** Stage 4 (entity match) is skipped if the database doesn't answer within this time: the check falls back to stages 1–3. */
export const ENTITY_TIMEOUT_MS = 400;
/** A category needs this many approved questions to be offered as an Unlimited filter. */
export const MIN_CATEGORY_QUESTIONS = 3;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type Mode = "daily" | "unlimited";

export type Submission = {
  questionId: string;
  input: string;
  status: "correct" | "incorrect" | "expired";
  /** Answer slug within the question. */
  answerId: string | null;
  matchedBy: "exact" | "fuzzy" | null;
  score: number;
  tier: Tier | null;
  share: number | null;
  /** Which rarity basis produced the score (null for misses). */
  basis: RarityBasis | null;
  /** Distinct players behind an observed score. */
  sample: number | null;
  elapsedMs: number;
};

/** Server-side record of the latest double-check for the current question (never sent to clients). */
export type Precheck = {
  index: number;
  /** Distinct checks used on this question. */
  checks: number;
  /** Server time of the latest check (ms). */
  at: number;
  /** Normalized input that was checked; confirming requires the same key. */
  key: string;
  kind: "match" | "possible" | "vague" | "none";
  /** Candidate answer slugs, in the order shown to the player. */
  answerIds: string[];
  by: "exact" | "fuzzy" | null;
};

export type CheckView = {
  status: "match" | "possible" | "vague" | "none" | "limit" | "expired";
  /** Labels only: no ids, scores or rarity before the final submission. */
  candidates: Localized[];
  checksLeft: number;
  /** Latest server time at which this check can still be confirmed (ms). */
  confirmBy: number | null;
};

export type Session = {
  id: string;
  playerId: string;
  mode: Mode;
  dateKey: string | null;
  rarityModel: string;
  questionIds: string[];
  /** Index of the question currently being played (== length when finished). */
  index: number;
  servedAt: number | null;
  submissions: Submission[];
  createdAt: number;
  finishedAt: number | null;
  /** Ranked daily sessions score against the challenge's frozen snapshot. */
  frozenScores: FrozenScores | null;
  /** Latest double-check for the current question, if any. */
  precheck?: Precheck | null;
};

/** Pre-game view of an existing ride (no answers, no scores per answer beyond the player's own history). */
export type PeekView = {
  sessionId: string;
  mode: Mode;
  total: number;
  dateKey: string | null;
  index: number;
  finished: boolean;
  /** The current question has been served and its clock is still running. */
  live: boolean;
  runningScore: number;
  history: { status: Submission["status"]; score: number; tier: Tier | null }[];
};

/** Pre-check that belongs to the session's current question, if any. */
function currentCheck(s: Session): Precheck | null {
  return s.precheck && s.precheck.index === s.index ? s.precheck : null;
}

/** When the current question stops accepting answers: base deadline, extended only by a timely pre-check. */
export function closesAt(s: Session): number | null {
  if (s.servedAt === null) return null;
  const base = s.servedAt + ANSWER_MS + GRACE_MS;
  const pc = currentCheck(s);
  return pc ? Math.max(base, pc.at + CONFIRM_GRACE_MS) : base;
}

export class GameError extends Error {
  constructor(
    public code: "not_found" | "forbidden" | "out_of_order" | "not_served" | "finished" | "unavailable" | "bad_choice",
    message?: string,
  ) {
    super(message ?? code);
  }
}

/** Stage 4 lookup for one question (null = stage disabled). */
export type EntityLookupFor = (questionId: string) => EntityLookup | null;

type Deps = { store?: SessionStore; now: () => number; random: () => number; bank?: () => Promise<Bank>; entityLookup?: EntityLookupFor };

/** Default stage 4: the knowledge-engine tables in Postgres. Off without a database, or with ENTITY_MATCH=0. */
const defaultEntityLookup: EntityLookupFor = (questionId) => {
  const sql = process.env.ENTITY_MATCH === "0" ? null : getSql();
  return sql ? (key) => entityMatch(sql, questionId, key) : null;
};

/** Resolves to null on timeout or error: the game never waits on, or fails because of, stage 4. */
async function lookupWithin(lookup: EntityLookup, key: string, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([lookup(key), new Promise<null>((r) => (timer = setTimeout(() => r(null), ms)))]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Live scores for a question under the bank's current statistics. */
function liveTable(bank: Bank, questionId: string): Record<string, Rarity> {
  return rarityTable(bank.get(questionId), bank.counts(questionId));
}

/** Score lookup that honours a frozen daily snapshot when present. */
export function scoreFor(bank: Bank, frozen: FrozenScores | null, questionId: string, slug: string): Rarity {
  const f = frozen?.[questionId]?.[slug];
  if (f) return { score: f.score, share: f.share, tier: tierFor(f.score), basis: f.basis ?? "estimated", n: f.n ?? 0 };
  const r = liveTable(bank, questionId)[slug];
  if (!r) throw new Error(`Unknown answer ${slug} for ${questionId}`);
  return r;
}

/** Snapshot of every answer's score, taken once per daily so all players are scored by the same model. */
export function freezeScores(bank: Bank, questionIds: string[]): FrozenScores {
  const out: FrozenScores = {};
  for (const qid of questionIds) {
    out[qid] = Object.fromEntries(
      Object.entries(liveTable(bank, qid)).map(([slug, r]) => [slug, { score: r.score, share: r.share, basis: r.basis, n: r.n }]),
    );
  }
  return out;
}

export function createEngine(deps: Partial<Deps> = {}) {
  const now = deps.now ?? (() => Date.now());
  const random = deps.random ?? Math.random;
  const loadBank = deps.bank ?? getBank;
  const store = async () => deps.store ?? defaultStore();
  const entityLookup = deps.entityLookup ?? defaultEntityLookup;
  /** Under-played questions come up a little more often, so they reach observed rarity sooner. */
  const explore = (bank: Bank) => (q: QuestionDef) => ((bank.counts(q.id)?.n ?? 0) < MIN_SAMPLE ? EXPLORE_WEIGHT : 1);

  const expiredSub = (questionId: string, input: string, elapsedMs: number): Submission => ({
    questionId,
    input,
    status: "expired",
    answerId: null,
    matchedBy: null,
    score: 0,
    tier: null,
    share: null,
    basis: null,
    sample: null,
    elapsedMs,
  });

  function advance(s: Session) {
    s.index += 1;
    s.servedAt = null;
    s.precheck = null;
    if (s.index >= s.questionIds.length) s.finishedAt = now();
  }

  function own(s: Session, playerId: string) {
    if (s.playerId !== playerId) throw new GameError("forbidden");
  }

  async function pickUnlimited(st: SessionStore, bank: Bank, playerId: string, category?: CategoryId, difficulty?: Difficulty): Promise<string[]> {
    // Filters use the stored difficulty; a question without one never matches a difficulty filter.
    const pool = bank.questions.filter((q) => (!category || q.category === category) && (!difficulty || q.difficulty === difficulty));
    if (pool.length < (category || difficulty ? MIN_CATEGORY_QUESTIONS : 1)) throw new GameError("unavailable");
    const count = Math.min(QUESTIONS_PER_GAME, pool.length);
    const history = await st.recentQuestionIds(playerId, RECENT_SESSIONS);
    // Keep at least 4 games' worth of candidates so category and difficulty balance still have room.
    const { exclude, seen } = freshness(pool.map((q) => q.id), history, count * 4);
    const ex = explore(bank);
    const weight = (q: QuestionDef) => ex(q) * (seen.has(q.id) ? SEEN_WEIGHT : 1);
    const picked = pickQuestions(pool.filter((q) => !exclude.has(q.id)), random, count, weight);
    if (picked.length < count) {
      const used = new Set(picked.map((q) => q.id));
      picked.push(...pickQuestions(pool.filter((q) => !used.has(q.id)), random, count - picked.length, weight));
    }
    return picked.map((q) => q.id);
  }

  return {
    /**
     * Creates (or resumes) a ride. Never serves a question: the clock starts on the first `serve`.
     * `requestId` (client-generated UUID) makes Start idempotent: retries and double clicks return the same ride.
     */
    async start(playerId: string, mode: Mode, opts: { category?: CategoryId; difficulty?: Difficulty; requestId?: string } = {}): Promise<Session> {
      const [st, bank] = await Promise.all([store(), loadBank()]);
      const key = dateKey(new Date(now()));
      await st.ensurePlayer(playerId);
      let reqId = opts.requestId && UUID_RE.test(opts.requestId) ? opts.requestId : null;
      if (reqId) {
        const prior = await st.get(reqId);
        if (prior) {
          own(prior, playerId);
          if (prior.mode !== mode) throw new GameError("forbidden");
          // A daily retried after midnight must not resume yesterday's ride: start today's under a fresh id.
          if (mode === "daily" && prior.dateKey !== key) reqId = null;
          else return prior;
        }
      }

      let daily: DailyChallenge | null = null;
      if (mode === "daily") {
        const existing = await st.findDaily(playerId, key);
        if (existing) return existing;
        daily = await st.getOrCreateDaily(key, async () => {
          // Runs once per day (when the daily is first created): leave out the last two weeks' daily questions.
          const recent = await st.recentDailyQuestionIds(key, DAILY_FRESH_DAYS);
          const ids = dailyQuestions(bank.questions, key, { recent, weight: explore(bank) }).map((q) => q.id);
          return { dateKey: key, questionIds: ids, rarityModel: bank.rarityModel, bankVersion: bank.version, scores: freezeScores(bank, ids) };
        });
      }
      const questionIds = daily ? daily.questionIds : await pickUnlimited(st, bank, playerId, opts.category, opts.difficulty);
      const created = await st.createSession({
        id: reqId ?? randomUUID(),
        playerId,
        mode,
        dateKey: daily ? key : null,
        rarityModel: daily ? daily.rarityModel : bank.rarityModel,
        questionIds,
        index: 0,
        servedAt: null,
        submissions: [],
        createdAt: now(),
        finishedAt: null,
        frozenScores: daily ? daily.scores : null,
        precheck: null,
      });
      own(created, playerId);
      // A conflicting concurrent start (same requestId, other mode) must never hand back the wrong kind of ride.
      if (created.mode !== mode || (mode === "daily" && created.dateKey !== key)) throw new GameError("forbidden");
      return created;
    },

    /** Serves the current question and starts its timer. Idempotent: re-serving never resets the clock. */
    async serve(id: string, playerId: string): Promise<{ session: Session; question: PublicQuestion | null; deadline: number | null }> {
      if (!UUID_RE.test(id)) throw new GameError("not_found");
      const [st, bank] = await Promise.all([store(), loadBank()]);
      const out = await st.mutate(id, (s) => {
        own(s, playerId);
        // Abandoned question past its deadline ⇒ expired, then move on.
        if (s.servedAt !== null && s.index < s.questionIds.length && now() > closesAt(s)!) {
          s.submissions.push(expiredSub(s.questionIds[s.index], "", ANSWER_MS));
          advance(s);
        }
        if (s.index >= s.questionIds.length) return null;
        if (s.servedAt === null) s.servedAt = now();
        return { question: toPublic(bank.get(s.questionIds[s.index]), s.index), deadline: s.servedAt + ANSWER_MS };
      });
      if (!out) throw new GameError("not_found");
      return { session: out.session, question: out.result?.question ?? null, deadline: out.result?.deadline ?? null };
    },

    async submit(
      id: string,
      playerId: string,
      index: number,
      input: string,
      /** Index into the latest pre-check's candidates: the entity the player confirmed. */
      choice?: number,
    ): Promise<{ session: Session; result: Submission | { status: "retry" } }> {
      if (!UUID_RE.test(id)) throw new GameError("not_found");
      const [st, bank] = await Promise.all([store(), loadBank()]);
      const out = await st.mutate(id, (s): Submission | { status: "retry" } => {
        own(s, playerId);
        if (s.finishedAt !== null) throw new GameError("finished");
        if (index !== s.index) throw new GameError("out_of_order");
        if (s.servedAt === null) throw new GameError("not_served");

        const q = bank.get(s.questionIds[s.index]);
        const elapsed = now() - s.servedAt;
        const trimmed = input.trim().slice(0, 120);
        const pc = currentCheck(s);
        // The final input must be exactly what was double-checked (same normalized key) to use its result or grace.
        const confirms = pc !== null && trimmed !== "" && pc.key === normalizeAnswer(trimmed);
        if (choice !== undefined && (!confirms || !Number.isInteger(choice) || choice < 0 || choice >= pc!.answerIds.length)) {
          throw new GameError("bad_choice");
        }
        const inTime = elapsed <= ANSWER_MS + GRACE_MS || (confirms && now() <= pc!.at + CONFIRM_GRACE_MS);
        const timed = Math.min(elapsed, ANSWER_MS + GRACE_MS);

        let m: ReturnType<typeof matchAnswer>;
        if (choice !== undefined) m = { kind: "match", answerId: pc!.answerIds[choice], by: pc!.by ?? "exact" };
        else if (confirms && pc!.kind === "match") m = { kind: "match", answerId: pc!.answerIds[0], by: "exact" };
        else if (confirms && pc!.kind === "vague") m = { kind: "ambiguous" };
        // Checked and the player declined every suggestion: never swap in a different entity.
        else if (confirms) m = { kind: "none" };
        else m = matchAnswer(q, trimmed); // unchecked (e.g. timer ran out before a check)

        let sub: Submission;
        if (!inTime || !trimmed) {
          sub = expiredSub(q.id, trimmed, Math.min(elapsed, ANSWER_MS));
        } else {
          if (m.kind === "ambiguous") return { status: "retry" };
          if (m.kind === "match") {
            const r = scoreFor(bank, s.frozenScores, q.id, m.answerId);
            sub = {
              questionId: q.id,
              input: trimmed,
              status: "correct",
              answerId: m.answerId,
              matchedBy: m.by,
              score: r.score,
              tier: r.tier,
              share: r.share,
              basis: r.basis,
              sample: r.basis === "observed" ? r.n : null,
              elapsedMs: timed,
            };
          } else {
            sub = { questionId: q.id, input: trimmed, status: "incorrect", answerId: null, matchedBy: null, score: 0, tier: null, share: null, basis: null, sample: null, elapsedMs: timed };
          }
        }
        s.submissions.push(sub);
        advance(s);
        return sub;
      });
      if (!out) throw new GameError("not_found");
      return out;
    },

    /**
     * Double-check without consuming the question: reports MATCH / POSSIBLE / NOT RECOGNIZED
     * with candidate labels only (no ids, scores or rarity). Re-checking the same input is free;
     * each distinct input uses one of MAX_CHECKS per question.
     */
    async check(id: string, playerId: string, index: number, input: string): Promise<{ session: Session; view: CheckView }> {
      if (!UUID_RE.test(id)) throw new GameError("not_found");
      const [st, bank] = await Promise.all([store(), loadBank()]);
      const viewOf = (s: Session, p: Precheck, status: CheckView["status"] = p.kind): CheckView => {
        const q = bank.get(s.questionIds[s.index]);
        const label = (slug: string): Localized => {
          const a = q.answers.find((x) => x.id === slug)!;
          return { en: a.en, fr: a.fr ?? a.en };
        };
        return {
          status,
          candidates: p.answerIds.map(label),
          checksLeft: MAX_CHECKS - p.checks,
          confirmBy: Math.max(s.servedAt! + ANSWER_MS, p.at + CONFIRM_GRACE_MS),
        };
      };
      // Set when stages 1–3 recognized nothing: stage 4 (entity match) is then asked outside the transaction.
      let unknown: { questionId: string; key: string } | null = null;
      const out = await st.mutate(id, (s): CheckView => {
        unknown = null;
        own(s, playerId);
        if (s.finishedAt !== null) throw new GameError("finished");
        if (index !== s.index) throw new GameError("out_of_order");
        if (s.servedAt === null) throw new GameError("not_served");
        const q = bank.get(s.questionIds[s.index]);
        const pc = currentCheck(s);
        const used = pc?.checks ?? 0;
        const view = (p: Precheck, status: CheckView["status"] = p.kind): CheckView => viewOf(s, p, status);
        if (now() - s.servedAt > ANSWER_MS + GRACE_MS) return { status: "expired", candidates: [], checksLeft: MAX_CHECKS - used, confirmBy: null };
        const trimmed = input.trim().slice(0, 120);
        const key = normalizeAnswer(trimmed);
        if (!key) return { status: "none", candidates: [], checksLeft: MAX_CHECKS - used, confirmBy: null };
        if (pc && pc.key === key) return view(pc); // same input again: idempotent, free
        if (used >= MAX_CHECKS) return { status: "limit", candidates: [], checksLeft: 0, confirmBy: null };
        const r = checkAnswer(q, trimmed);
        const ids = r.kind === "match" || r.kind === "possible" ? r.answerIds : [];
        s.precheck = { index: s.index, checks: used + 1, at: now(), key, kind: r.kind, answerIds: ids, by: ids.length ? (r as { by: "exact" | "fuzzy" }).by : null };
        if (r.kind === "none" && key.length >= 3) unknown = { questionId: q.id, key };
        return view(s.precheck);
      });
      if (!out) throw new GameError("not_found");

      // Stage 4: the input is a known name of an ingested entity that is one (and only one) answer of this question.
      // Bounded by a timeout; on any failure the "not recognized" result simply stands.
      const u = unknown as { questionId: string; key: string } | null;
      const lookup = u ? entityLookup(u.questionId) : null;
      if (u && lookup) {
        const e = await lookupWithin(lookup, u.key, ENTITY_TIMEOUT_MS);
        if (e?.kind === "match" && bank.get(u.questionId).answers.some((a) => a.id === e.answerId)) {
          const up = await st.mutate(id, (s): CheckView | null => {
            const pc = currentCheck(s);
            // Only upgrade the very check we just made (same question, same input, still unanswered).
            if (s.finishedAt !== null || s.questionIds[s.index] !== u.questionId || !pc || pc.key !== u.key || pc.kind !== "none") return null;
            s.precheck = { ...pc, kind: "match", answerIds: [e.answerId], by: "exact" };
            return viewOf(s, s.precheck);
          });
          if (up?.result) return { session: up.session, view: up.result };
        }
      }
      return { session: out.session, view: out.result };
    },

    /**
     * Read-only: the player's existing ride (today's daily, or a given session id) WITHOUT creating
     * a session or serving a question, so a pre-game screen never starts a clock. Null if none/not owned.
     */
    async peek(playerId: string, q: { mode: "daily" } | { id: string }): Promise<PeekView | null> {
      const st = await store();
      let s: Session | null;
      if ("mode" in q) s = await st.findDaily(playerId, dateKey(new Date(now())));
      else s = UUID_RE.test(q.id) ? await st.get(q.id) : null;
      if (!s || s.playerId !== playerId) return null;
      // The served question's window already closed: record its expiry now (exactly what the next serve would do),
      // so the lobby doesn't offer to continue a stop that can no longer be answered. This never starts a clock.
      if (s.finishedAt === null && s.servedAt !== null && s.index < s.questionIds.length && now() > closesAt(s)!) {
        const out = await st.mutate(s.id, (m) => {
          if (m.finishedAt === null && m.servedAt !== null && m.index < m.questionIds.length && now() > closesAt(m)!) {
            m.submissions.push(expiredSub(m.questionIds[m.index], "", ANSWER_MS));
            advance(m);
          }
          return null;
        });
        if (out) s = out.session;
      }
      const finished = s.finishedAt !== null;
      const close = closesAt(s);
      return {
        sessionId: s.id,
        mode: s.mode,
        total: s.questionIds.length,
        dateKey: s.dateKey,
        index: s.index,
        finished,
        // A question is "live" only while it can still be answered; resuming it never restarts its clock.
        live: !finished && close !== null && now() <= close,
        runningScore: s.submissions.reduce((t, x) => t + x.score, 0),
        history: s.submissions.map((x) => ({ status: x.status, score: x.score, tier: x.tier })),
      };
    },

    /** Read-only lookup without ownership check; callers must only expose finished sessions. */
    async get(id: string): Promise<Session | null> {
      if (!UUID_RE.test(id)) return null;
      return (await store()).get(id);
    },
  };
}

export const engine = createEngine();

/** What players see after answering: the matched answer plus a few examples, never the whole catalog mid-game. */
/** The answers a finished round reveals, as entities: the player's match, the 3 most common, the 2 rarest. */
export function revealedAnswers(bank: Bank, frozen: FrozenScores | null, questionId: string, answerId: string | null) {
  const q = bank.get(questionId);
  const score = (slug: string) => scoreFor(bank, frozen, q.id, slug).score;
  // Most common = lowest score under the same model the player was scored with.
  const sorted = [...q.answers].sort((a, b) => score(a.id) - score(b.id) || b.est - a.est || a.id.localeCompare(b.id));
  return {
    q,
    score,
    matched: answerId ? q.answers.find((a) => a.id === answerId) : undefined,
    popular: sorted.slice(0, 3),
    rarest: sorted.slice(-2).reverse(),
  };
}

export function revealFor(bank: Bank, frozen: FrozenScores | null, questionId: string, answerId: string | null) {
  const { q, score, matched, popular, rarest } = revealedAnswers(bank, frozen, questionId, answerId);
  const label = (a: (typeof q.answers)[number]): Localized => ({ en: a.en, fr: a.fr ?? a.en });
  const entry = (a: (typeof q.answers)[number]) => ({ ...label(a), score: score(a.id) });
  return {
    matched: matched ? label(matched) : null,
    popular: popular.map(entry),
    rarest: rarest.map(entry),
    total: q.answers.length,
  };
}

/** `day` (daily sessions only): how the day's players answered, for the "x of N players" line. */
export function summarize(bank: Bank, s: Session, day?: Record<string, DayCounts> | null) {
  return {
    id: s.id,
    mode: s.mode,
    dateKey: s.dateKey,
    rarityModel: s.rarityModel,
    finished: s.finishedAt !== null,
    total: s.submissions.reduce((t, x) => t + x.score, 0),
    max: s.questionIds.length * 100,
    rounds: s.submissions.map((x, i) => {
      const q = bank.get(x.questionId);
      return {
        index: i,
        prompt: q.prompt,
        category: q.category,
        input: x.input,
        status: x.status,
        score: x.score,
        tier: x.tier,
        share: x.share,
        basis: x.basis,
        sample: x.sample,
        today: day?.[x.questionId] ? { players: day[x.questionId].players, same: x.answerId ? (day[x.questionId].bySlug[x.answerId] ?? 0) : 0 } : null,
        reveal: revealFor(bank, s.frozenScores, x.questionId, x.answerId),
      };
    }),
  };
}
