import { describe, expect, it } from "vitest";
import { checkDifficultyConfig, DIFFICULTY_CONFIG, difficultyGap, observedDifficulty } from "@/lib/game/difficulty";
import { difficultyQuota } from "@/lib/game/daily";
import { answerRarityStats, MIN_SAMPLE } from "@/lib/game/scoring";
import type { QuestionDef } from "@/lib/game/types";

const q = {
  id: "q", category: "transit", scope: "island", prompt: { en: "", fr: "" }, eligibility: { en: "", fr: "" }, verification: "official-data",
  reviewStatus: "approved", sources: [], ambiguous: [],
  answers: [{ id: "a", en: "A", aliases: [], est: 90 }, { id: "b", en: "B", aliases: [], est: 45 }, { id: "c", en: "C", aliases: [], est: 9 }],
} as unknown as QuestionDef;

describe("difficulty configuration", () => {
  it("is valid, keeps three levels and the 7-question mix", () => {
    expect(checkDifficultyConfig(DIFFICULTY_CONFIG)).toEqual([]);
    expect(Object.keys(DIFFICULTY_CONFIG.mix)).toEqual(["easy", "medium", "hard"]);
    expect(difficultyQuota(7)).toEqual({ easy: 3, medium: 3, hard: 1 });
  });

  it("rejects inconsistent settings", () => {
    expect(checkDifficultyConfig({ ...DIFFICULTY_CONFIG, mix: { easy: 0.5, medium: 0.5, hard: 0.5 } })).toHaveLength(1);
    expect(checkDifficultyConfig({ ...DIFFICULTY_CONFIG, observed: { minPlayers: 0, easyAtLeast: 0.3, hardBelow: 0.6 } })).toHaveLength(2);
  });

  it("observed difficulty needs enough players, then follows the success rate", () => {
    const min = DIFFICULTY_CONFIG.observed.minPlayers;
    expect(observedDifficulty(min - 1, min - 1)).toEqual({ level: null, successRate: 1, players: min - 1 });
    expect(observedDifficulty(0, 0)).toEqual({ level: null, successRate: null, players: 0 });
    expect(observedDifficulty(100, 70).level).toBe("easy");
    expect(observedDifficulty(100, 69).level).toBe("medium");
    expect(observedDifficulty(100, 40).level).toBe("medium");
    expect(observedDifficulty(100, 39).level).toBe("hard");
    expect(difficultyGap("easy", "hard")).toBe(2);
    expect(difficultyGap("medium", "medium")).toBe(0);
    expect(difficultyGap(null, "hard")).toBeNull();
    expect(difficultyGap("easy", null)).toBeNull();
  });
});

describe("player-based rarity statistics", () => {
  it("with too few players: shows counts, but the live score is the labelled estimate", () => {
    const s = answerRarityStats(q, { playersTried: 20, playersCorrect: 10, bySlug: { a: 8, b: 2 } });
    expect(s.map((x) => x.basis)).toEqual(["estimated", "estimated", "estimated"]);
    expect(s.map((x) => x.liveScore)).toEqual(s.map((x) => x.estimatedScore));
    expect(s[0]).toMatchObject({ players: 8, discoveryRate: 0.4, frequency: 0.8 });
    expect(s[2]).toMatchObject({ players: 0, discoveryRate: 0, frequency: 0 });
  });

  it("with enough players: observed, difficulty-adjusted (among correct players), estimate kept apart", () => {
    const n = MIN_SAMPLE * 2;
    // The estimate thinks "c" is rare; players find it as often as "a".
    const s = answerRarityStats(q, { playersTried: n * 4, playersCorrect: n, bySlug: { a: n / 2, c: n / 2 } });
    expect(s.map((x) => x.basis)).toEqual(["observed", "observed", "observed"]);
    const [a, b, c] = s;
    expect(c.estimatedScore).toBeGreaterThan(a.estimatedScore); // unchanged by play
    expect(c.liveScore).toBeLessThan(c.estimatedScore); // players made it common
    expect(b.liveScore).toBeGreaterThan(a.liveScore); // nobody found b
    expect(a).toMatchObject({ discoveryRate: 0.125, frequency: 0.5 }); // hard question: raw rate low, adjusted rate not
  });

  it("nobody played: no rates", () => {
    expect(answerRarityStats(q, { playersTried: 0, playersCorrect: 0, bySlug: {} })[0]).toMatchObject({ discoveryRate: null, frequency: null, basis: "estimated" });
  });
});
