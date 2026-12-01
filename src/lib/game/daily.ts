import { normalizeAnswer } from "./normalize";
import type { CategoryId } from "./types";
import { DIFFICULTY_CONFIG, type Difficulty } from "./difficulty";

export const GAME_TZ = "America/Toronto";
export const QUESTIONS_PER_GAME = 7;

/** YYYY-MM-DD for the given instant in Montréal time (midnight reset in America/Toronto). */
export function dateKey(at: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: GAME_TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

function fnv1a(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function seededRandom(seed: string): () => number {
  let a = fnv1a(seed);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type { Difficulty } from "./difficulty";

/** Target difficulty mix of a game (Phase K; configured in `difficulty.ts`); the picker meets it when the pool allows, then relaxes it. */
export const DIFFICULTY_MIX: Record<Difficulty, number> = DIFFICULTY_CONFIG.mix;

/**
 * Relative chance of a category's questions coming up first (1 = neutral). The picker still takes one
 * question per category before repeating any, so weights decide which categories fill a game, not how often
 * one category repeats.
 */
export const CATEGORY_WEIGHTS: Partial<Record<CategoryId, number>> = {};

/** Two questions whose answer sets overlap this much (shared / smaller set) are too alike for one game. */
export const NEAR_DUPLICATE = 0.6;

type Pickable = { id: string; category: CategoryId; difficulty?: Difficulty; answers?: { en: string }[] };

/** Per-game difficulty caps from DIFFICULTY_MIX by largest remainder (7 questions → 3 easy, 3 medium, 1 hard). */
export function difficultyQuota(count: number): Record<Difficulty, number> {
  const levels = Object.keys(DIFFICULTY_MIX) as Difficulty[];
  const raw = levels.map((d) => DIFFICULTY_MIX[d] * count);
  const q = raw.map(Math.floor);
  const order = raw.map((r, i) => [r - Math.floor(r), i] as const).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let k = 0; q.reduce((a, b) => a + b, 0) < count; k++) q[order[k % order.length][1]]++;
  return Object.fromEntries(levels.map((d, i) => [d, q[i]])) as Record<Difficulty, number>;
}

// Normalized answer keys per question object, computed on first use only: the bank's question objects are reused
// across requests (5-minute cache), and a pick only ever compares the few candidates it actually considers.
const keyCache = new WeakMap<object, Set<string>>();
function answerKeys(q: Pickable): Set<string> {
  let k = keyCache.get(q);
  if (!k) keyCache.set(q, (k = new Set((q.answers ?? []).map((a) => normalizeAnswer(a.en)).filter(Boolean))));
  return k;
}

function tooAlike(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  let shared = 0;
  for (const k of a) if (b.has(k)) shared++;
  return shared / Math.min(a.size, b.size) >= NEAR_DUPLICATE;
}

/**
 * Picks `count` questions: one per category before any category repeats, the DIFFICULTY_MIX quota, and never two
 * near-identical questions (overlapping answer sets) in one game. Each rule is relaxed in turn (difficulty, then
 * category, then similarity) only when the pool can't satisfy it, so small or single-category pools still fill.
 * Deterministic for a given `rand`.
 */
export function pickQuestions<Q extends Pickable>(pool: Q[], rand: () => number, count = QUESTIONS_PER_GAME, weight: (q: Q) => number = () => 1): Q[] {
  // Weighted random order (Efraimidis–Spirakis): key = u^(1/w); with all weights 1 this is a uniform shuffle.
  // w = category weight × the caller's per-question weight (freshness, exploration).
  const ordered = [...pool]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((q) => ({ q, k: rand() ** (1 / Math.max((CATEGORY_WEIGHTS[q.category] ?? 1) * weight(q), 1e-6)) }))
    .sort((a, b) => b.k - a.k)
    .map((x) => x.q);
  const quota = difficultyQuota(count);
  const picked: Q[] = [];
  const cats = new Set<CategoryId>();
  const levels: Record<Difficulty, number> = { easy: 0, medium: 0, hard: 0 };
  const passes: { category: boolean; difficulty: boolean; similar: boolean }[] = [
    { category: true, difficulty: true, similar: true },
    { category: true, difficulty: false, similar: true },
    { category: false, difficulty: false, similar: true },
    { category: false, difficulty: false, similar: false },
  ];
  for (const rule of passes) {
    for (const q of ordered) {
      if (picked.length >= count) return picked;
      if (picked.includes(q)) continue;
      if (rule.category && cats.has(q.category)) continue;
      if (rule.difficulty && q.difficulty && levels[q.difficulty] >= quota[q.difficulty]) continue;
      if (rule.similar && picked.some((p) => tooAlike(answerKeys(p), answerKeys(q)))) continue;
      picked.push(q);
      cats.add(q.category);
      if (q.difficulty) levels[q.difficulty]++;
    }
  }
  return picked;
}

/** Dailies avoid the questions of this many previous dailies while the rest of the bank is large enough. */
export const DAILY_FRESH_DAYS = 14;

/**
 * The daily's questions: deterministic for the day (and stored once created, so every player gets the same ride).
 * `recent` = questions of the previous dailies; they are left out when enough other questions remain
 * (at least 6 games' worth), so a question doesn't come back within two weeks.
 */
export function dailyQuestions<Q extends Pickable>(pool: Q[], key: string, opts: { recent?: Iterable<string>; weight?: (q: Q) => number } = {}): Q[] {
  const recent = new Set(opts.recent ?? []);
  const fresh = pool.filter((q) => !recent.has(q.id));
  const usable = fresh.length >= QUESTIONS_PER_GAME * 6 ? fresh : pool;
  return pickQuestions(usable, seededRandom(`montreallion-daily:${key}`), QUESTIONS_PER_GAME, opts.weight);
}

/**
 * Unlimited freshness: which questions to leave out and how to weight the rest, given the player's history
 * (question ids, most recent first). The most recently seen questions are excluded, but never so many that fewer
 * than `keep` candidates remain (so category and difficulty balance still work); older ones stay possible at a
 * lower weight, and never-seen questions are preferred.
 */
export function freshness(poolIds: string[], history: string[], keep: number): { exclude: Set<string>; seen: Set<string> } {
  const inPool = new Set(poolIds);
  const order = [...new Set(history)].filter((id) => inPool.has(id));
  const room = Math.max(0, poolIds.length - keep);
  return { exclude: new Set(order.slice(0, room)), seen: new Set(order) };
}
