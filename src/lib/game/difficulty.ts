/**
 * Difficulty configuration (Montréallion 2.0, step 9). Three levels, by owner decision (2026-11-30); the brief's five
 * would split a 345-question bank too thinly for the per-difficulty modes.
 *
 * Two separate ideas, never mixed:
 *   • editorial difficulty — the knowledge a question asks for, set by family rules in `etl/montreallion_etl/difficulty.py`
 *     (or by hand). It drives the game's difficulty filter and the daily mix. It does not change by itself.
 *   • observed difficulty — what players actually do: the share of distinct players who found any accepted answer.
 *     Only computed once a question has `minPlayers` players; before that it is `null`, never guessed. A clear
 *     disagreement with the editorial level is reported for review (admin, step 10) rather than applied automatically.
 *
 * Answer rarity is a third, independent thing (see `scoring.ts`).
 */
import type { QuestionDef } from "./types";

export type Difficulty = NonNullable<QuestionDef["difficulty"]>;

export const DIFFICULTIES = ["easy", "medium", "hard"] as const satisfies readonly Difficulty[];

export type DifficultyConfig = {
  /** Target share of each level in a game (daily and unlimited); the picker relaxes it when the pool can't meet it. */
  mix: Record<Difficulty, number>;
  observed: {
    /** Distinct players a question needs before its observed difficulty is computed. */
    minPlayers: number;
    /** Success rate (players who found an accepted answer / players who tried) at or above which a question plays easy. */
    easyAtLeast: number;
    /** Success rate below which a question plays hard. */
    hardBelow: number;
  };
};

export const DIFFICULTY_CONFIG: DifficultyConfig = {
  mix: { easy: 0.4, medium: 0.4, hard: 0.2 },
  observed: { minPlayers: 30, easyAtLeast: 0.7, hardBelow: 0.4 },
};

export function checkDifficultyConfig(c: DifficultyConfig): string[] {
  const errors: string[] = [];
  const total = DIFFICULTIES.reduce((s, d) => s + c.mix[d], 0);
  if (DIFFICULTIES.some((d) => !(c.mix[d] >= 0))) errors.push("mix: every level needs a share ≥ 0");
  if (Math.abs(total - 1) > 1e-9) errors.push(`mix: shares must add up to 1 (got ${total})`);
  const o = c.observed;
  if (!Number.isInteger(o.minPlayers) || o.minPlayers < 1) errors.push("observed.minPlayers must be a positive integer");
  if (!(0 < o.hardBelow && o.hardBelow < o.easyAtLeast && o.easyAtLeast <= 1)) errors.push("observed: need 0 < hardBelow < easyAtLeast ≤ 1");
  return errors;
}

export type ObservedDifficulty = { level: Difficulty | null; successRate: number | null; players: number };

/** Observed difficulty from distinct-player counts; `level` is null until there are enough players. */
export function observedDifficulty(playersTried: number, playersCorrect: number, cfg: DifficultyConfig = DIFFICULTY_CONFIG): ObservedDifficulty {
  if (playersTried < cfg.observed.minPlayers) return { level: null, successRate: playersTried ? playersCorrect / playersTried : null, players: playersTried };
  const rate = playersCorrect / playersTried;
  const level: Difficulty = rate >= cfg.observed.easyAtLeast ? "easy" : rate < cfg.observed.hardBelow ? "hard" : "medium";
  return { level, successRate: rate, players: playersTried };
}

/** Levels apart (0 = agree). Only a gap of 2 (easy vs hard), or 1 with a large sample, is worth an editor's time. */
export function difficultyGap(editorial: Difficulty | undefined | null, observed: Difficulty | null): number | null {
  if (!editorial || !observed) return null;
  return Math.abs(DIFFICULTIES.indexOf(editorial) - DIFFICULTIES.indexOf(observed));
}
