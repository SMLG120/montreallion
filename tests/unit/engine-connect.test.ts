import { describe, expect, it, vi } from "vitest";
import { seedBank } from "@/lib/game/bank";
import { DAILY_FRESH_DAYS, dailyQuestions, freshness, QUESTIONS_PER_GAME } from "@/lib/game/daily";
import { createEngine, ENTITY_TIMEOUT_MS, type EntityLookupFor } from "@/lib/game/engine";
import { createMemoryStore } from "@/lib/game/store";
import type { EntityLookup } from "@/lib/game/validate";

const P = "33333333-3333-4333-8333-333333333333";
const bank = async () => seedBank();
const DAY = 24 * 60 * 60 * 1000;

function setup(lookup?: EntityLookup | null) {
  let t = Date.parse("2026-11-21T15:00:00Z");
  const calls: string[] = [];
  const entityLookup: EntityLookupFor = () => (lookup ? (key) => (calls.push(key), lookup(key)) : null);
  const engine = createEngine({ store: createMemoryStore(), now: () => t, bank, entityLookup });
  return { engine, calls, tick: (ms: number) => (t += ms), at: (ms: number) => (t = ms) };
}

async function firstQuestion(e: ReturnType<typeof setup>) {
  const s = await e.engine.start(P, "unlimited");
  const { question } = await e.engine.serve(s.id, P);
  e.tick(2000);
  return { s, q: seedBank().get(question!.id) };
}

describe("live stage 4 (entity match) in the answer check", () => {
  it("upgrades an unrecognized input to a match, and the confirmed submit scores it", async () => {
    let target = "";
    const e = setup(async () => ({ kind: "match", answerId: target }));
    const { s, q } = await firstQuestion(e);
    const answer = q.answers[q.answers.length - 1];
    target = answer.id;
    const { view } = await e.engine.check(s.id, P, 0, "Zyxwv Former Name");
    expect(view.status).toBe("match");
    expect(view.candidates).toEqual([{ en: answer.en, fr: answer.fr ?? answer.en }]);
    expect(e.calls).toEqual(["zyxwvformername"]);
    const { result } = await e.engine.submit(s.id, P, 0, "Zyxwv Former Name");
    expect(result).toMatchObject({ status: "correct", answerId: answer.id, matchedBy: "exact" });
  });

  it("is not asked when stages 1–3 decide, or for very short inputs", async () => {
    const lookup = vi.fn<EntityLookup>(async () => ({ kind: "none" }));
    const e = setup(lookup);
    const { s, q } = await firstQuestion(e);
    expect((await e.engine.check(s.id, P, 0, q.answers[0].en)).view.status).toBe("match");
    expect((await e.engine.check(s.id, P, 0, "Zq")).view.status).toBe("none");
    expect(lookup).not.toHaveBeenCalled();
  });

  it("never accepts on ambiguity, unknown ids, errors or a slow database", async () => {
    const cases: EntityLookup[] = [
      async () => ({ kind: "ambiguous" }),
      async () => ({ kind: "match", answerId: "not-an-answer-of-this-question" }),
      async () => {
        throw new Error("db down");
      },
      () => new Promise((r) => setTimeout(() => r({ kind: "match", answerId: "x" }), ENTITY_TIMEOUT_MS + 300)),
    ];
    for (const lookup of cases) {
      const e = setup(lookup);
      const { s } = await firstQuestion(e);
      const started = Date.now();
      expect((await e.engine.check(s.id, P, 0, "Zyxwv Former Name")).view.status).toBe("none");
      expect(Date.now() - started).toBeLessThan(ENTITY_TIMEOUT_MS + 250);
      expect((await e.engine.submit(s.id, P, 0, "Zyxwv Former Name")).result.status).toBe("incorrect");
    }
  });

  it("without a lookup (no database) the game works exactly as before", async () => {
    const e = setup(null);
    const { s } = await firstQuestion(e);
    expect((await e.engine.check(s.id, P, 0, "Zyxwv Former Name")).view.status).toBe("none");
    expect(e.calls).toEqual([]);
  });
});

describe("question freshness", () => {
  it("freshness() excludes the most recent questions but always keeps enough candidates", () => {
    const pool = Array.from({ length: 50 }, (_, i) => `q${i}`);
    const history = ["q1", "q2", "q1", "x-not-in-pool", "q3", "q4"];
    expect(freshness(pool, history, 28)).toEqual({ exclude: new Set(["q1", "q2", "q3", "q4"]), seen: new Set(["q1", "q2", "q3", "q4"]) });
    const long = pool.slice(0, 40);
    const f = freshness(pool, long, 28);
    expect(f.exclude.size).toBe(22); // 50 − 28
    expect([...f.exclude]).toEqual(long.slice(0, 22)); // the most recent ones
    expect(f.seen.size).toBe(40);
  });

  it("Unlimited serves no repeated question across many games while the bank allows", async () => {
    const e = setup(null);
    const seen = new Set<string>();
    const games = 12;
    for (let g = 0; g < games; g++) {
      const s = await e.engine.start(P, "unlimited");
      for (const id of s.questionIds) seen.add(id);
      e.tick(60_000);
    }
    expect(seen.size).toBe(games * QUESTIONS_PER_GAME);
  });

  it("dailies don't repeat a question within two weeks, stay deterministic, and keep balance", async () => {
    const e = setup(null);
    const start = Date.parse("2026-12-01T15:00:00Z");
    const all: string[] = [];
    for (let d = 0; d < DAILY_FRESH_DAYS + 1; d++) {
      e.at(start + d * DAY);
      const s = await e.engine.start(P, "daily");
      all.push(...s.questionIds);
      const cats = new Set(s.questionIds.map((id) => seedBank().get(id).category));
      expect(cats.size).toBe(QUESTIONS_PER_GAME); // one per category, as before
    }
    expect(new Set(all).size).toBe(all.length);
    const qs = seedBank().questions;
    const recent = all.slice(0, 14);
    expect(dailyQuestions(qs, "2026-12-20", { recent }).map((q) => q.id)).toEqual(dailyQuestions(qs, "2026-12-20", { recent }).map((q) => q.id));
    expect(dailyQuestions(qs, "2026-12-20", { recent }).some((q) => recent.includes(q.id))).toBe(false);
    // A pool too small to avoid recent questions still fills the game.
    const small = qs.slice(0, 20);
    expect(dailyQuestions(small, "2026-12-20", { recent: small.map((q) => q.id) })).toHaveLength(QUESTIONS_PER_GAME);
  });
});
