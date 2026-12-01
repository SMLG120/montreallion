import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Sql } from "@/lib/server/db";
import { answerKeys } from "@/lib/game/match";
import type { CategoryId } from "@/lib/game/types";

const URL = process.env.TEST_DATABASE_URL;
const P1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const P2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

describe.skipIf(!URL)("Postgres store (integration)", () => {
  let sql: Sql;
  let t = Date.parse("2026-11-21T15:00:00Z");
  const now = () => t;
  type Mods = {
    engine: typeof import("@/lib/game/engine");
    bank: typeof import("@/lib/game/bank");
    store: typeof import("@/lib/game/store-postgres");
    rate: typeof import("@/lib/server/rate-limit-pg");
  };
  let m: Mods;
  let engine: ReturnType<Mods["engine"]["createEngine"]>;

  const g = globalThis as unknown as { __mlBank?: unknown; __mlSql?: unknown; __mlStore?: unknown };
  const answerFor = (qid: string) => m.bank.seedBank().get(qid).answers[0].en;
  const smallCategory = () => {
    const sizes = new Map<CategoryId, number>();
    for (const q of m.bank.seedBank().questions) sizes.set(q.category, (sizes.get(q.category) ?? 0) + 1);
    const fits = [...sizes].filter(([, n]) => n >= m.engine.MIN_CATEGORY_QUESTIONS);
    return fits.sort((x, y) => x[1] - y[1])[0][0];
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = URL;
    delete g.__mlSql;
    delete g.__mlBank;
    delete g.__mlStore;
    const db = await import("../../scripts/db.ts");
    const admin = db.connect(URL);
    await db.reset(admin, URL);
    await db.migrate(admin, () => {});
    await db.seed(admin, () => {});
    await admin.end();

    m = {
      engine: await import("@/lib/game/engine"),
      bank: await import("@/lib/game/bank"),
      store: await import("@/lib/game/store-postgres"),
      rate: await import("@/lib/server/rate-limit-pg"),
    };
    sql = (await import("@/lib/server/db")).getSql()!;
    engine = m.engine.createEngine({ store: m.store.createPostgresStore(sql, m.bank.getBank), now });
  });

  afterAll(async () => {
    await sql?.end();
  });

  it("loads the same approved bank from the database as the seed file", async () => {
    const db = await m.bank.getBank();
    const seed = m.bank.seedBank();
    // The DB version lists every bank file that contributed an approved question, the same files the bundled bank lists.
    expect(db.version.replace(/^db:/, "").split("+").sort()).toEqual(seed.version.split("+").sort());
    expect(db.questions.map((q) => q.id).sort()).toEqual(seed.questions.map((q) => q.id).sort());
    for (const q of seed.questions) {
      const dq = db.get(q.id);
      expect(dq.answers.map((a) => a.id).sort()).toEqual(q.answers.map((a) => a.id).sort());
      // Same normalized match keys (the seeder drops aliases that duplicate a label's key).
      for (const a of q.answers) {
        expect(answerKeys(dq.answers.find((x) => x.id === a.id)!).sort()).toEqual(answerKeys(a).sort());
      }
      expect(db.answerDbId(q.id, q.answers[0].id)).toBeTypeOf("number");
    }
  });

  it("plays a full daily game with transactional persistence and answer stats", async () => {
    const s = await engine.start(P1, "daily");
    for (let i = 0; i < 7; i++) {
      const { question } = await engine.serve(s.id, P1);
      t += 2000;
      await engine.submit(s.id, P1, i, i === 2 ? "nope nope" : answerFor(question!.id));
    }
    const [row] = await sql`select current_index, total_score, finished_at from sessions where id = ${s.id}`;
    const subs = await sql`select position, status, score, answer_id from submissions where session_id = ${s.id} order by position`;
    expect(subs.map((x) => x.position)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(subs.filter((x) => x.status === "correct")).toHaveLength(6);
    expect(row.current_index).toBe(7);
    expect(row.finished_at).not.toBeNull();
    expect(row.total_score).toBe(subs.reduce((t, x) => t + x.score, 0));
    const [stats] = await sql`select sum(attempts)::int as attempts, sum(correct)::int as correct from question_stats`;
    expect(stats).toEqual({ attempts: 7, correct: 6 });
    const reloaded = await engine.get(s.id);
    expect(reloaded!.submissions.filter((x) => x.answerId)).toHaveLength(6);
  });

  it("allows exactly one answer when two submits race (row lock + unique position)", async () => {
    const s = await engine.start(P2, "unlimited");
    const { question } = await engine.serve(s.id, P2);
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => engine.submit(s.id, P2, 0, answerFor(question!.id))),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results) if (r.status === "rejected") expect(r.reason).toMatchObject({ code: expect.stringMatching(/out_of_order|not_served/) });
    const [{ n }] = await sql`select count(*)::int as n from submissions where session_id = ${s.id}`;
    expect(n).toBe(1);
  });

  it("creates one daily session per player even under concurrent starts", async () => {
    const P3 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const sessions = await Promise.all(Array.from({ length: 5 }, () => engine.start(P3, "daily")));
    expect(new Set(sessions.map((x) => x.id)).size).toBe(1);
    const [{ n }] = await sql`select count(*)::int as n from sessions where player_id = ${P3}`;
    expect(n).toBe(1);
    const [{ d }] = await sql`select count(*)::int as d from daily_challenges`;
    expect(d).toBe(1);
  });

  it("Start with a requestId is idempotent under concurrency, and peek never creates or serves", async () => {
    const rid = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    expect(await engine.peek(P2, { id: rid })).toBeNull();
    const all = await Promise.all([1, 2, 3].map(() => engine.start(P2, "unlimited", { requestId: rid })));
    expect(new Set(all.map((s) => s.id))).toEqual(new Set([rid]));
    const [{ n }] = await sql`select count(*)::int as n from sessions where id = ${rid}`;
    expect(n).toBe(1);
    expect(await engine.peek(P2, { id: rid })).toMatchObject({ index: 0, live: false });
    await expect(engine.start(P1, "unlimited", { requestId: rid })).rejects.toThrow();
  });

  it("freezes daily scoring even if rarity weights change mid-day", async () => {
    const P4 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const s = await engine.start(P4, "daily");
    const qid = s.questionIds[0];
    const top = m.bank.seedBank().get(qid).answers.slice().sort((a, b) => b.est - a.est)[0];
    const frozen = s.frozenScores![qid][top.id].score;
    // Make the most common answer suddenly very rare, and drop the bank cache.
    await sql`update answers set est_weight = 1 where question_id = ${qid} and slug = ${top.id}`;
    delete g.__mlBank;
    await engine.serve(s.id, P4);
    const { result } = await engine.submit(s.id, P4, 0, top.en);
    expect(result).toMatchObject({ status: "correct", score: frozen });
    await sql`update answers set est_weight = ${top.est} where question_id = ${qid} and slug = ${top.id}`;
    delete g.__mlBank;
  });

  it("rejects foreign players and malformed ids", async () => {
    const s = await engine.start(P1, "unlimited");
    await expect(engine.serve(s.id, P2)).rejects.toMatchObject({ code: "forbidden" });
    await expect(engine.serve("not-a-uuid", P1)).rejects.toMatchObject({ code: "not_found" });
    expect(await engine.get("00000000-0000-4000-8000-000000000000")).toBeNull();
  });

  it("counts requests per key in a shared fixed window", async () => {
    const counts = [];
    for (let i = 0; i < 3; i++) counts.push(await m.rate.pgRateHit(sql, "test:key", 60));
    expect(counts).toEqual([1, 2, 3]);
    await sql`update rate_limits set window_start = now() - interval '2 minutes' where key = 'test:key'`;
    expect(await m.rate.pgRateHit(sql, "test:key", 60)).toBe(1);
  });

  it("denies client roles (anon/authenticated) access to game data via RLS and grants", async () => {
    await sql.begin(async (tx) => {
      await tx`grant usage on schema public to anon`;
      await tx`set local role anon`;
      const cats = await tx`select id from categories`;
      expect(cats.length).toBe(10);
    });
    for (const table of ["answers", "answer_aliases", "sessions", "submissions", "players", "questions"]) {
      await expect(
        sql.begin(async (tx) => {
          await tx`set local role anon`;
          await tx.unsafe(`select * from ${table} limit 1`);
        }),
      ).rejects.toThrow(/permission denied/);
    }
    // Even if someone later grants SELECT by mistake, RLS (no policies) still returns nothing.
    await sql`grant select on answers to authenticated`;
    await sql`grant usage on schema public to authenticated`;
    const rows = await sql.begin(async (tx) => {
      await tx`set local role authenticated`;
      return tx`select * from answers`;
    });
    expect(rows.length).toBe(0);
    await sql`revoke select on answers from authenticated`;
  });

  it("counts distinct players per answer (replays don't inflate rarity) and loads them into the bank", async () => {
    const st = m.store.createPostgresStore(sql, m.bank.getBank);
    const unlimited = m.engine.createEngine({ store: st, now, random: () => 0 });
    const P3 = "c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3";
    // Play whole games in the smallest category until no-repeat picking runs out and a question comes back.
    const category = smallCategory();
    const seen = new Map<string, string>();
    const played: { qid: string; slug: string }[] = [];
    for (let game = 0; game < 12 && !played.length; game++) {
      const s = await unlimited.start(P3, "unlimited", { category });
      for (let i = 0; i < s.questionIds.length; i++) {
        const { question } = await unlimited.serve(s.id, P3);
        t += 2000;
        const { result } = await unlimited.submit(s.id, P3, i, answerFor(question!.id));
        if (result.status !== "correct") throw new Error("expected correct");
        const prev = seen.get(question!.id);
        if (prev !== undefined && !played.length) {
          expect(result.answerId).toBe(prev); // same question + same answer, by the same player
          played.push({ qid: question!.id, slug: result.answerId! });
        }
        seen.set(question!.id, result.answerId!);
      }
    }
    expect(played.length).toBe(1);
    const [row] = await sql<{ correct_count: number; players: number }[]>`
      select st.correct_count, st.players from answer_stats st join answers a on a.id = st.answer_id
      where a.question_id = ${played[0].qid} and a.slug = ${played[0].slug}`;
    const [{ c }] = await sql<{ c: number }[]>`
      select count(*)::int as c from answer_players ap join answers a on a.id = ap.answer_id
      where a.question_id = ${played[0].qid} and a.slug = ${played[0].slug}`;
    expect(row.players).toBe(c);
    expect(row.correct_count).toBeGreaterThanOrEqual(row.players + 1);

    delete g.__mlBank;
    const bank = await m.bank.getBank();
    expect(bank.rarityModel).toBe("observed-v1");
    const counts = bank.counts(played[0].qid)!;
    expect(counts.bySlug[played[0].slug]).toBe(row.players);
    expect(counts.n).toBe(Object.values(counts.bySlug).reduce((a, b) => a + b, 0));
    // Below MIN_SAMPLE the live score is still the estimate.
    expect(m.engine.scoreFor(bank, null, played[0].qid, played[0].slug).basis).toBe("estimated");
  });

  it("ranks the daily leaderboard in SQL with ties, names and the caller's row; counts the day's answers", async () => {
    t = Date.parse("2026-11-25T15:00:00Z");
    const st = m.store.createPostgresStore(sql, m.bank.getBank);
    const e = m.engine.createEngine({ store: st, now });
    const ps = ["dddddddd-dddd-4ddd-8ddd-dddddddddddd", "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", "ffffffff-ffff-4fff-8fff-ffffffffffff"];
    for (const [pi, p] of ps.entries()) {
      const s = await e.start(p, "daily");
      const rounds = pi === 2 ? 2 : 7;
      for (let i = 0; i < rounds; i++) {
        const { question } = await e.serve(s.id, p);
        t += 1000 * (pi + 1);
        await e.submit(s.id, p, i, i === 6 && pi === 1 ? "nope" : answerFor(question!.id));
      }
    }
    await st.setDisplayName(ps[1], "Émile");
    expect(await st.getDisplayName(ps[1])).toBe("Émile");
    const board = await st.leaderboard("2026-11-25", ps[1], 1);
    expect(board.players).toBe(2); // the abandoned ride isn't ranked
    expect(board.top).toHaveLength(1);
    expect(board.top[0]).toMatchObject({ rank: 1, you: false, name: null });
    expect(board.you).toMatchObject({ rank: 2, you: true, name: "Émile" });
    expect(board.top[0].tag).toMatch(/^\d{4}$/);
    expect(JSON.stringify(board)).not.toMatch(/dddddddd|eeeeeeee/);

    const day = await st.dailyCounts("2026-11-25");
    const s0 = (await st.findDaily(ps[0], "2026-11-25"))!;
    expect(day[s0.questionIds[0]].players).toBe(3);
    expect(day[s0.questionIds[6]].players).toBe(2);
    expect(day[s0.questionIds[6]].bySlug[s0.submissions[6].answerId!]).toBe(1);

    const [sess] = await sql<{ total_elapsed_ms: number; basis: string }[]>`
      select s.total_elapsed_ms, (select rarity_basis from submissions where session_id = s.id and position = 0) as basis
      from sessions s where s.id = ${s0.id}`;
    expect(sess.total_elapsed_ms).toBe(7000);
    expect(sess.basis).toBe("estimated");
  });

  it("admin reviews apply, refuse stale content, survive reseeding, and export to the ETL decisions file", async () => {
    const admin = await import("@/lib/server/admin-data");
    const db = await import("../../scripts/db.ts");
    const [gen] = await sql<{ id: string; content_hash: string }[]>`
      select id, content_hash from questions where id like 'gen-%' and review_status = 'in_review' order by id limit 1`;
    expect(gen).toBeTruthy();
    expect(await admin.reviewQuestion(sql, gen.id, "approved", "Tester", "", "not-the-hash")).toBe("stale");
    expect(await admin.reviewQuestion(sql, gen.id, "approved", "Tester", "checked vs source", gen.content_hash)).toBe("ok");
    expect((await m.bank.getBank()).questions.some((q) => q.id === gen.id)).toBe(true); // cache invalidated

    const quiet = () => {};
    await db.seed(sql, quiet);
    const [after] = await sql<{ review_status: string }[]>`select review_status from questions where id = ${gen.id}`;
    expect(after.review_status).toBe("approved");

    const { mkdtempSync, writeFileSync, readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const file = join(mkdtempSync(join(tmpdir(), "ml-")), "decisions.json");
    writeFileSync(file, "{}");
    await db.exportReviews(sql, quiet, file);
    const exported = JSON.parse(readFileSync(file, "utf8"));
    const [{ etl }] = await sql<{ etl: string }[]>`select generator->>'contentHash' as etl from questions where id = ${gen.id}`;
    expect(exported[gen.id]).toMatchObject({ status: "approved", reviewer: "Tester", contentHash: etl, note: "checked vs source" });

    // A review pinned to different content no longer applies after reseeding.
    await sql`insert into question_reviews (question_id, status, reviewer, content_hash) values (${gen.id}, 'rejected', 'Old', 'other-hash')`;
    await db.seed(sql, quiet);
    const [reset] = await sql<{ review_status: string }[]>`select review_status from questions where id = ${gen.id}`;
    expect(reset.review_status).toBe("in_review");
    m.bank.invalidateBank();
    // Reseeds the full bank twice: ~15 s on CI runners, close to the 20 s default, so give it room.
  }, 60_000);

  it("appeals: only own finished incorrect answers; accepting as alias makes the input match and survives reseeding", async () => {
    const appeals = await import("@/lib/server/appeals");
    const admin = await import("@/lib/server/admin-data");
    const db = await import("../../scripts/db.ts");
    const { matchAnswer } = await import("@/lib/game/match");
    t = Date.parse("2026-11-26T15:00:00Z");
    const st = m.store.createPostgresStore(sql, m.bank.getBank);
    const e = m.engine.createEngine({ store: st, now });
    const P = "abababab-abab-4bab-8bab-abababababab";
    const s = await e.start(P, "daily");
    const WEIRD = "Zzyzx Qwerty Plonk";
    for (let i = 0; i < 7; i++) {
      const { question } = await e.serve(s.id, P);
      t += 1000;
      await e.submit(s.id, P, i, i === 0 ? WEIRD : answerFor(question!.id));
    }
    expect(await appeals.createAppeal(sql, s.id, "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd", 0, null)).toBe("not_found");
    expect(await appeals.createAppeal(sql, s.id, P, 1, null)).toBe("not_appealable"); // correct answer
    expect(await appeals.createAppeal(sql, s.id, P, 0, "it's a real place")).toBe("ok");
    expect(await appeals.createAppeal(sql, s.id, P, 0, null)).toBe("duplicate");
    expect(await appeals.appealsForSession(sql, s.id, P)).toEqual({ 0: "open" });

    const open = await admin.listAppeals(sql, "open");
    const ap = open.find((a) => a.input === WEIRD)!;
    expect(ap.key).toBe("zzyzxqwertyplonk");
    expect(ap.nearest.length).toBeGreaterThan(0);
    const qid = s.questionIds[0];
    const target = m.bank.seedBank().get(qid).answers.at(-1)!.id;
    expect(await admin.resolveAppeal(sql, ap.id, "alias", "Tester", "", "no-such-answer")).toBe("bad_answer");
    expect(await admin.resolveAppeal(sql, ap.id, "alias", "Tester", "verified", target)).toBe("ok");
    expect(await admin.resolveAppeal(sql, ap.id, "rejected", "Tester", "", undefined)).toBe("not_open");
    expect(await appeals.appealsForSession(sql, s.id, P)).toEqual({ 0: "accepted" });

    const matched = () => m.bank.getBank().then((b) => matchAnswer(b.get(qid), WEIRD));
    expect(await matched()).toMatchObject({ kind: "match", answerId: target });
    await db.seed(sql, () => {});
    m.bank.invalidateBank();
    expect(await matched()).toMatchObject({ kind: "match", answerId: target });
    // Past score is unchanged.
    const [sub] = await sql<{ status: string; score: number }[]>`select status::text, score from submissions where session_id = ${s.id} and position = 0`;
    expect(sub).toEqual({ status: "incorrect", score: 0 });
  });

  it("returns a player's recent question ids for no-repeat Unlimited", async () => {
    const st = m.store.createPostgresStore(sql, m.bank.getBank);
    const recent = await st.recentQuestionIds("abababab-abab-4bab-8bab-abababababab", 4);
    expect(recent).toHaveLength(7);
  });

  it("party rooms: jsonb state under row locks survives concurrent answers and rejects duplicate codes", async () => {
    const party = await import("@/lib/game/party");
    const { createPostgresPartyStore } = await import("@/lib/game/party-store");
    const store = createPostgresPartyStore(sql);
    const bank = m.bank.seedBank();
    const T = Date.now();
    const ids = ["11111111-0000-4000-8000-000000000001", "11111111-0000-4000-8000-000000000002", "11111111-0000-4000-8000-000000000003"];
    const room = party.createRoom("QWE23", ids[0], "Ana", { rounds: 3, category: null }, T);
    expect(await store.create(room)).toBe(true);
    expect(await store.create(room)).toBe(false);
    await store.mutate("QWE23", (s) => {
      party.join(s, ids[1], "Bo", T);
      party.join(s, ids[2], "Cy", T);
      party.start(s, ids[0], bank, () => 0.4, T);
    });
    const s0 = (await store.get("QWE23"))!;
    const right = bank.get(s0.questionIds[0]).answers[0].en;
    // Three simultaneous answers: all recorded, round closes exactly once.
    await Promise.all(ids.map((id, i) => store.mutate("QWE23", (s) => party.submit(s, id, bank, 0, i === 2 ? "nope" : right, T + 1000 + i))));
    const s1 = (await store.get("QWE23"))!;
    expect(Object.keys(s1.answers[0])).toHaveLength(3);
    expect(s1.roundClosedAt).not.toBeNull();
    // A duplicate submit is rejected and changes nothing.
    await expect(store.mutate("QWE23", (s) => party.submit(s, ids[0], bank, 0, right, T + 2000))).rejects.toThrow(party.PartyError);
    const v = party.view(s1, bank, ids[1], T + 3000);
    expect(v.phase).toBe("reveal");
    expect(v.reveal!.answers.filter((a) => a.status === "correct")).toHaveLength(2);
    const [{ status }] = await sql<{ status: string }[]>`select status from party_rooms where code = 'QWE23'`;
    expect(status).toBe("playing");
    expect(await store.get("ZZZZ2")).toBeNull();
  });

  it("links guest players to an account without ever moving a player to another account", async () => {
    const store = m.store.createPostgresStore(sql, m.bank.getBank);
    const U1 = "11111111-1111-4111-8111-111111111111";
    const U2 = "22222222-2222-4222-8222-222222222222";
    expect(await store.linkAccount(U1, P1)).toBe(true);
    expect(await store.linkAccount(U1, P1)).toBe(true); // idempotent
    expect(await store.linkAccount(U2, P1)).toBe(false); // already someone else's: refused
    expect(await store.linkAccount(U1, P2)).toBe(true); // second device
    expect(await store.accountPlayers(U1)).toEqual([P1, P2]);
    expect(await store.accountPlayers(U2)).toEqual([]);

    const rides = await store.finishedRides(await store.accountPlayers(U1), 50);
    expect(rides.length).toBeGreaterThanOrEqual(1);
    const [db] = await sql`select total_score from sessions where id = ${rides[0].id}`;
    expect(rides[0].total).toBe(db.total_score);
    expect(rides[0].tiers).toHaveLength(7);
    expect(rides.every((r) => r.finishedAt > 0)).toBe(true);
    // Only the opaque user id is stored with game data: no email column anywhere on the game database.
    const cols = await sql`select column_name from information_schema.columns where table_schema = 'public' and column_name ilike '%email%'`;
    expect(cols).toHaveLength(0);
    // Neon Auth (Better Auth) ids are opaque strings, not necessarily UUIDs.
    expect(await store.linkAccount("ba_user_7Qx2", P2)).toBe(false); // P2 already belongs to U1
  });

  it("account profiles: owner-only via Postgres RLS on a restricted role; partial updates; constraints", async () => {
    const store = m.store.createPostgresStore(sql, m.bank.getBank);
    const A = "ba_A_9f3k2mQ";
    const B = "ba_B_x81LpzR";
    expect(await store.getProfile(A)).toBeNull();
    expect(await store.saveProfile(A, { displayName: "Alice", appearance: { jacket: "j2" } })).toEqual({ displayName: "Alice", appearance: { jacket: "j2" } });
    expect(await store.saveProfile(A, { appearance: { jacket: "j1" } })).toEqual({ displayName: "Alice", appearance: { jacket: "j1" } }); // name kept
    expect(await store.saveProfile(A, { displayName: null })).toEqual({ displayName: null, appearance: { jacket: "j1" } }); // look kept
    await store.saveProfile(B, { displayName: "Bob" });
    expect((await store.getProfile(B))?.displayName).toBe("Bob");

    // Acting as A at the database level: B's row is invisible, unchangeable and can't be created or deleted.
    const asA = <T,>(fn: (tx: Sql) => Promise<T>) =>
      sql.begin(async (tx) => {
        await tx`select set_config('montreallion.user_id', ${A}, true)`;
        await tx`set local role montreallion_account`;
        return fn(tx as unknown as Sql);
      });
    expect(await asA((tx) => tx`select user_id from account_profiles`)).toEqual([{ user_id: A }]);
    expect((await asA((tx) => tx`update account_profiles set display_name = 'Hacked' where user_id = ${B}`)).count).toBe(0);
    expect((await store.getProfile(B))?.displayName).toBe("Bob");
    await expect(asA((tx) => tx`insert into account_profiles (user_id, display_name) values (${"ba_C_new"}, 'Mallory')`)).rejects.toThrow(/row-level security/);
    await expect(asA((tx) => tx`delete from account_profiles where user_id = ${A}`)).rejects.toThrow(/permission denied/);
    await expect(asA((tx) => tx`update account_profiles set user_id = ${B} where user_id = ${A}`)).rejects.toThrow(/permission denied/);
    await expect(asA((tx) => tx`update account_profiles set created_at = now()`)).rejects.toThrow(/permission denied/);
    await expect(asA((tx) => tx`select * from sessions limit 1`)).rejects.toThrow(/permission denied/); // nothing else either
    // Without the user setting, the role sees nothing at all.
    const none = await sql.begin(async (tx) => {
      await tx`set local role montreallion_account`;
      return tx`select user_id from account_profiles`;
    });
    expect(none).toHaveLength(0);

    // Shape and size limits hold even for the owner.
    await expect(store.saveProfile(A, { displayName: "x" })).rejects.toThrow(/check constraint/);
    await expect(store.saveProfile(A, { appearance: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`k${i}`, "v".repeat(20)])) })).rejects.toThrow(/check constraint/);
    const role = await sql`select rolcanlogin, rolbypassrls, rolsuper from pg_roles where rolname = 'montreallion_account'`;
    expect(role).toEqual([{ rolcanlogin: false, rolbypassrls: false, rolsuper: false }]);
  });

  it("migrations are safe to re-run: re-applying them and migrate() again keep every question, difficulty and answer type", async () => {
    const snap = () => sql`select id, review_status, difficulty, answer_type from questions order by id`;
    const before = await snap();
    const answers = (await sql`select count(*)::int as n from answers`)[0].n;
    const { readdirSync, readFileSync } = await import("node:fs");
    const dir = `${import.meta.dirname}/../../supabase/migrations`;
    for (const f of readdirSync(dir).filter((f) => f >= "20261126" && f.endsWith(".sql")).sort()) await sql.unsafe(readFileSync(`${dir}/${f}`, "utf8"));
    const db = await import("../../scripts/db.ts");
    const logs: string[] = [];
    await db.migrate(sql, (l) => logs.push(l));
    expect(logs).toEqual([]);
    expect(await snap()).toEqual(before);
    expect((await sql`select count(*)::int as n from answers`)[0].n).toBe(answers);
    expect(before.filter((q) => q.review_status === "approved" && !q.difficulty)).toEqual([]);
  });

  it("reseeding is idempotent: answer ids stay stable and labels/aliases are rewritten exactly once", async () => {
    const snap = async () => ({
      answers: await sql`select id, question_id, slug, label_en, est_weight from answers order by id`,
      aliases: (await sql`select count(*)::int as n from answer_aliases where source = 'seed'`)[0].n,
      approved: (await sql`select count(*)::int as n from questions where review_status = 'approved'`)[0].n,
    });
    const before = await snap();
    const db = await import("../../scripts/db.ts");
    await db.seed(sql, () => {});
    const after = await snap();
    expect(after.answers).toEqual(before.answers);
    expect(after.aliases).toBe(before.aliases);
    expect(after.approved).toBe(before.approved);
  });

  it("generation-engine questions load in review with their explanation, confidence and evidence refs", async () => {
    const rows = await sql`select id, review_status, explanation_en, explanation_fr, (generator->>'confidence')::numeric as confidence
                           from questions where generator->>'template' like 'engine-%' order by id`;
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.review_status).toBe("in_review"); // never published without a person (approval mode "manual")
      expect(r.explanation_en?.length).toBeGreaterThan(20);
      expect(r.explanation_fr?.length).toBeGreaterThan(20);
      expect(Number(r.confidence)).toBeGreaterThan(0);
    }
    const [noRefs] = await sql`select count(*)::int as n from answers a join questions q on q.id = a.question_id
                               where q.generator->>'template' like 'engine-%' and coalesce(cardinality(a.refs), 0) = 0`;
    expect(noRefs.n).toBe(0);
  });

  it("knowledge-engine schema: one entity per external id, deduplicated relationships and queue rows, server-only tables", async () => {
    const [e1] = await sql`insert into entities (external_id, canonical_name, name_en, name_fr, entity_type)
                           values ('wikidata:Q_test_berri', 'Berri-UQAM', 'Berri-UQAM', 'Berri-UQAM', 'metro_station') returning id`;
    const [e2] = await sql`insert into entities (external_id, canonical_name, entity_type) values ('wikidata:Q_test_green', 'Green Line', 'metro_line') returning id`;
    await expect(sql`insert into entities (external_id, canonical_name, entity_type) values ('wikidata:Q_test_berri', 'Berri', 'metro_station')`).rejects.toThrow(/unique/);
    await expect(sql`insert into entities (external_id, canonical_name, entity_type) values ('no prefix', 'X', 'thing')`).rejects.toThrow(/check/);

    await sql`insert into entity_relationships (subject_id, predicate, object_id) values (${e1.id}, 'served_by', ${e2.id})`;
    await expect(sql`insert into entity_relationships (subject_id, predicate, object_id) values (${e1.id}, 'served_by', ${e2.id})`).rejects.toThrow(/unique/);
    await sql`insert into entity_relationships (subject_id, predicate, object_value) values (${e1.id}, 'opened', '1966')`;
    await expect(sql`insert into entity_relationships (subject_id, predicate, object_value) values (${e1.id}, 'opened', '1966')`).rejects.toThrow(/unique/);
    await expect(sql`insert into entity_relationships (subject_id, predicate) values (${e1.id}, 'opened')`).rejects.toThrow(/check/);

    await sql`insert into entity_aliases (entity_id, alias, normalized_alias, language, alias_type) values (${e1.id}, 'Berri', 'berri', 'fr', 'alias')`;
    const near = await sql`select entity_id from entity_aliases where normalized_alias % 'beri'`;
    expect(near.map((r) => r.entity_id)).toContain(e1.id); // pg_trgm available

    const qid = m.bank.seedBank().questions[0].id;
    await sql`insert into answer_submissions (question_id, normalized_answer, sample_input) values (${qid}, 'zzunknown', 'ZZ unknown')`;
    await expect(sql`insert into answer_submissions (question_id, normalized_answer, sample_input) values (${qid}, 'zzunknown', 'zz-unknown')`).rejects.toThrow(/unique/);
    const [sub] = await sql`select id from answer_submissions where question_id = ${qid} and normalized_answer = 'zzunknown'`;
    await expect(sql`insert into answer_reviews (answer_submission_id, reviewer, decision) values (${sub.id}, 'ai:test', 'accept_please')`).rejects.toThrow(/check/);
    await sql`insert into answer_reviews (answer_submission_id, reviewer, decision, confidence) values (${sub.id}, 'ai:test', 'needs_review', 0.4)`;

    expect((await sql`select count(*)::int as n from data_sources`)[0].n).toBeGreaterThanOrEqual(5);
    const rls = await sql`select relname from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and not relrowsecurity`;
    expect(rls).toEqual([]);
    await sql`delete from answer_submissions where normalized_answer = 'zzunknown'`;
    await sql`delete from entities where external_id like 'wikidata:Q_test_%'`;
  });

  it("ingestion loader: idempotent, incremental, resolves relationships later, keeps human verification, records jobs", async () => {
    const ing = await import("../../scripts/ingest.ts");
    const db = await import("../../scripts/db.ts");
    const quiet = () => {};
    const line = (id: string, name: string, rels: { predicate: string; object?: string; value?: string }[] = [], hash = name) => ({
      content_hash: hash,
      record: { source_id: "stm-gtfs", external_id: id, source_url: "https://www.stm.info/x", retrieved_at: "2026-11-30", metadata: { t: 1 } },
      entity: {
        external_id: id, canonical_name: name, name_en: name, name_fr: null, entity_type: "metro_station", lat: 45.5, lon: -73.6, description: null,
        aliases: [{ alias: name, language: "en", alias_type: "label" }, { alias: `Old ${name}`, language: "en", alias_type: "historical" }],
        relations: rels.map((r) => ({ predicate: r.predicate, object: r.object ?? null, value: r.value ?? null })),
      },
    });
    const station = line("gtfs:test:S1", "Testville", [{ predicate: "served_by", object: "gtfs:test:route:9" }, { predicate: "opened", value: "1966" }]);
    const first = await ing.ingestSource(sql, "stm-gtfs", [station], db.withRetry, quiet);
    expect(first).toMatchObject({ records: 1, unchanged: 0, written: 1, entities: 1, aliases: 2, relations: 2 });
    const rels = () => sql`select r.predicate, r.object_id, r.object_value from entity_relationships r join entities e on e.id = r.subject_id
                            where e.external_id = 'gtfs:test:S1' order by r.predicate`;
    // The line isn't loaded yet: its id is kept as a literal, nothing invented.
    expect(await rels()).toEqual([{ predicate: "opened", object_id: null, object_value: "1966" }, { predicate: "served_by", object_id: null, object_value: "gtfs:test:route:9" }]);

    // Same content again: nothing rewritten.
    expect(await ing.ingestSource(sql, "stm-gtfs", [station], db.withRetry, quiet)).toMatchObject({ unchanged: 1, written: 0 });

    // The line arrives later: the literal becomes a link.
    await ing.ingestSource(sql, "stm-gtfs", [line("gtfs:test:route:9", "Line 9")], db.withRetry, quiet);
    expect(await ing.resolveRelationships(sql)).toBe(1);
    const [lineRow] = await sql`select id from entities where external_id = 'gtfs:test:route:9'`;
    expect((await rels()).find((r) => r.predicate === "served_by")).toEqual({ predicate: "served_by", object_id: lineRow.id, object_value: null });

    // A human verification survives a changed re-ingest; aliases are rewritten from the new record.
    await sql`update entities set verification_status = 'verified' where external_id = 'gtfs:test:S1'`;
    await ing.ingestSource(sql, "stm-gtfs", [line("gtfs:test:S1", "Testville-Centre", [], "v2")], db.withRetry, quiet);
    const [e] = await sql`select canonical_name, verification_status from entities where external_id = 'gtfs:test:S1'`;
    expect(e).toEqual({ canonical_name: "Testville-Centre", verification_status: "verified" });
    const aliases = await sql`select alias from entity_aliases a join entities e on e.id = a.entity_id where e.external_id = 'gtfs:test:S1' order by alias`;
    expect(aliases.map((a) => a.alias)).toEqual(["Old Testville-Centre", "Testville-Centre"]);
    expect(await rels()).toEqual([]);

    const jobs = await sql`select status, stats from ingestion_jobs where source_id = 'stm-gtfs' order by id`;
    expect(jobs.length).toBeGreaterThanOrEqual(4);
    expect(jobs.every((j) => j.status === "succeeded")).toBe(true);

    // A line for the wrong source fails the job and is recorded as failed.
    await expect(ing.ingestSource(sql, "osm", [station], db.withRetry, quiet)).rejects.toThrow(/stm-gtfs/);
    const [failed] = await sql`select status, error from ingestion_jobs where source_id = 'osm' order by id desc limit 1`;
    expect(failed.status).toBe("failed");

    await sql`delete from entities where external_id like 'gtfs:test:%'`;
    await sql`delete from source_records where external_id like 'gtfs:test:%'`;
  });

  it("entity links: rule links replaced, human decisions kept, canonical ids follow auto + confirmed links", async () => {
    const ing = await import("../../scripts/ingest.ts");
    const db = await import("../../scripts/db.ts");
    const quiet = () => {};
    const ent = (id: string, source: string) => ({
      content_hash: id,
      record: { source_id: source, external_id: id, source_url: "https://example.org/x", retrieved_at: "2026-11-30", metadata: {} },
      entity: { external_id: id, canonical_name: id, name_en: id, name_fr: null, entity_type: "place", lat: null, lon: null, description: null, aliases: [], relations: [] },
    });
    await ing.ingestSource(sql, "wikidata", [ent("wikidata:QL1", "wikidata"), ent("wikidata:QL2", "wikidata")], db.withRetry, quiet);
    await ing.ingestSource(sql, "osm", [ent("osm:node/L1", "osm"), ent("osm:node/L2", "osm")], db.withRetry, quiet);
    await ing.ingestSource(sql, "stm-gtfs", [ent("gtfs:test:L1", "stm-gtfs")], db.withRetry, quiet);
    const link = (a: string, b: string, status: "auto" | "candidate") => ({ a, b, method: "name_coords", status, distance_m: 12.5, evidence: { name: "x" } });
    const canon = async (id: string) => (await sql`select c.external_id from entities e left join entities c on c.id = e.canonical_id where e.external_id = ${id}`)[0].external_id;

    await ing.loadLinks(sql, [link("osm:node/L1", "wikidata:QL1", "auto"), link("gtfs:test:L1", "wikidata:QL1", "auto"), link("osm:node/L2", "wikidata:QL2", "candidate")], db.withRetry, quiet);
    expect(await canon("osm:node/L1")).toBe("wikidata:QL1"); // Wikidata is the representative
    expect(await canon("gtfs:test:L1")).toBe("wikidata:QL1");
    expect(await canon("osm:node/L2")).toBeNull(); // a candidate joins nothing

    // A person confirms the candidate and rejects one auto link.
    const idOf = async (x: string) => (await sql`select id from entities where external_id = ${x}`)[0].id;
    const pair = async (x: string, y: string) => [await idOf(x), await idOf(y)].sort((p, q) => Number(p) - Number(q));
    const [c1, c2] = await pair("osm:node/L2", "wikidata:QL2");
    await sql`update entity_links set status = 'confirmed', reviewed_by = 'admin:test' where entity_a = ${c1} and entity_b = ${c2}`;
    const [r1, r2] = await pair("gtfs:test:L1", "wikidata:QL1");
    await sql`update entity_links set status = 'rejected', reviewed_by = 'admin:test' where entity_a = ${r1} and entity_b = ${r2}`;

    // Next run: the rules propose the same links again, minus the OSM L1 one (rule changed).
    await ing.loadLinks(sql, [link("gtfs:test:L1", "wikidata:QL1", "auto"), link("osm:node/L2", "wikidata:QL2", "candidate")], db.withRetry, quiet);
    const statuses = await sql`select a.external_id as a, b.external_id as b, l.status from entity_links l join entities a on a.id = l.entity_a join entities b on b.id = l.entity_b
                               where a.external_id like '%L%' and b.external_id like '%L%' order by 1, 2`;
    expect(statuses.map((r) => `${[r.a, r.b].sort().join("|")}|${r.status}`).sort()).toEqual(["gtfs:test:L1|wikidata:QL1|rejected", "osm:node/L2|wikidata:QL2|confirmed"].sort());
    expect(await canon("osm:node/L1")).toBeNull(); // its link is gone
    expect(await canon("gtfs:test:L1")).toBeNull(); // rejected
    expect(await canon("osm:node/L2")).toBe("wikidata:QL2"); // confirmed

    await sql`delete from entities where external_id in ('wikidata:QL1', 'wikidata:QL2', 'osm:node/L1', 'osm:node/L2', 'gtfs:test:L1')`;
  });

  it("validator stage 4 (entity match), referee evidence, and the LLM gateway's budget ledger", async () => {
    const ing = await import("../../scripts/ingest.ts");
    const db = await import("../../scripts/db.ts");
    const { entityMatch } = await import("../../src/lib/server/entity-match.ts");
    const { gatherEvidence } = await import("../../src/lib/server/referee.ts");
    const { Gateway, BudgetExceeded, LlmError } = await import("../../src/lib/server/llm.ts");
    const { z } = await import("zod");
    const quiet = () => {};
    const [qa, qb] = await sql<{ question_id: string; slug: string; refs: string[] }[]>`
      select question_id, slug, refs from answers where question_id = (select question_id from answers group by question_id having count(*) >= 5 order by question_id limit 1)
      order by slug limit 2`;
    const qid = qa.question_id;
    const ent = (id: string, name: string, aliases: string[]) => ({
      content_hash: id + aliases.join(),
      record: { source_id: "wikidata", external_id: id, source_url: `https://example.org/${id}`, retrieved_at: "2026-11-30", metadata: {} },
      entity: { external_id: id, canonical_name: name, name_en: name, name_fr: null, entity_type: "place", lat: null, lon: null, description: null,
                aliases: aliases.map((alias) => ({ alias, alias_type: "alias", language: null })), relations: [] },
    });
    await ing.ingestSource(sql, "wikidata", [ent("wikidata:QVA", "Zorblax Hall", ["Old Zorblax Hall", "Quimby Tower"]), ent("wikidata:QVB", "Quimby Tower", []),
                                             ent("wikidata:QVC", "Plinkett Arena", ["Old Zorblax Hall Annex"])], db.withRetry, quiet);
    try {
      await sql`update answers set refs = ${["wikidata:QVA"]} where question_id = ${qid} and slug = ${qa.slug}`;
      expect(await entityMatch(sql, qid, "oldzorblaxhall")).toEqual({ kind: "match", answerId: qa.slug }); // historical alias of the answer's entity
      expect(await entityMatch(sql, qid, "nothingknown")).toEqual({ kind: "none" });
      // "Quimby Tower" is an alias of the answer, but also the name of another entity that isn't an answer: not decided.
      expect(await entityMatch(sql, qid, "quimbytower")).toEqual({ kind: "none" });
      await sql`update answers set refs = ${["wikidata:QVB"]} where question_id = ${qid} and slug = ${qb.slug}`;
      expect(await entityMatch(sql, qid, "quimbytower")).toEqual({ kind: "ambiguous" }); // now it names two answers

      const ev = await gatherEvidence(sql, "Zorblax Hal");
      expect(ev[0]).toMatchObject({ id: "wikidata:QVA", url: "https://example.org/wikidata:QVA" });

      const provider = { name: "fake", model: "test-model", completeJson: async () => ({ data: { ok: true }, inputTokens: 1000, outputTokens: 1000, model: "test-model" }) };
      const parser = z.object({ ok: z.boolean() });
      const gw = new Gateway(provider, sql, { maxRequestsPerRun: 1, monthlyBudgetUsd: 100 }, "referee");
      expect(await gw.ask("s", "u", {}, parser)).toEqual({ ok: true });
      await expect(gw.ask("s", "u", {}, parser)).rejects.toThrow(BudgetExceeded);
      const [row] = await sql`select purpose, provider, input_tokens, cost_usd::float as cost, ok from ai_usage where model = 'test-model'`;
      expect(row).toEqual({ purpose: "referee", provider: "fake", input_tokens: 1000, cost: 0.03, ok: true }); // unknown model → highest price
      await expect(new Gateway(provider, sql, { maxRequestsPerRun: 5, monthlyBudgetUsd: 0.01 }, "referee").ask("s", "u", {}, parser)).rejects.toThrow(BudgetExceeded);
      const bad = new Gateway({ ...provider, completeJson: async () => ({ data: { ok: "yes" }, inputTokens: 1, outputTokens: 1, model: "test-model" }) },
                              sql, { maxRequestsPerRun: 5, monthlyBudgetUsd: 100 }, "referee");
      await expect(bad.ask("s", "u", {}, parser)).rejects.toThrow(LlmError);
      await expect(bad.ask("s", "u", {}, parser)).rejects.toThrow(LlmError);
      await expect(bad.ask("s", "u", {}, parser)).rejects.toThrow(/disabled/); // two failures in a row
      expect((await sql`select count(*)::int as n from ai_usage where model = 'test-model' and not ok`)[0].n).toBe(2);
    } finally {
      await sql`update answers set refs = ${qa.refs} where question_id = ${qid} and slug = ${qa.slug}`;
      await sql`update answers set refs = ${qb.refs} where question_id = ${qid} and slug = ${qb.slug}`;
      await sql`delete from ai_usage where model = 'test-model'`;
      await sql`delete from entities where external_id in ('wikidata:QVA', 'wikidata:QVB', 'wikidata:QVC')`;
    }
  });

  it("unknown-answer queue: idempotent harvest, deterministic + entity verification, AI pre-screen once, human decisions survive a reseed", async () => {
    const ing = await import("../../scripts/ingest.ts");
    const db = await import("../../scripts/db.ts");
    const uq = await import("../../src/lib/server/unknown-answers.ts");
    const { Gateway } = await import("../../src/lib/server/llm.ts");
    const quiet = () => {};
    const players = ["cccccccc-cccc-4ccc-8ccc-cccccccccc01", "cccccccc-cccc-4ccc-8ccc-cccccccccc02", "cccccccc-cccc-4ccc-8ccc-cccccccccc03"];
    const [qa, qb] = await sql<{ question_id: string; slug: string; label_en: string; refs: string[] }[]>`
      select question_id, slug, label_en, refs from answers where question_id = (select question_id from answers group by question_id having count(*) >= 5 order by question_id limit 1)
      order by slug limit 2`;
    const qid = qa.question_id;
    const [{ id: model }] = await sql<{ id: string }[]>`select id from rarity_models limit 1`;
    await ing.ingestSource(sql, "wikidata", [{
      content_hash: "uq1", record: { source_id: "wikidata", external_id: "wikidata:QUQ", source_url: "https://example.org/QUQ", retrieved_at: "2026-11-30", metadata: {} },
      entity: { external_id: "wikidata:QUQ", canonical_name: "Vandelay Plaza", name_en: "Vandelay Plaza", name_fr: null, entity_type: "place", lat: null, lon: null, description: null,
                aliases: [{ alias: "Old Vandelay Square", alias_type: "historical", language: null }], relations: [] },
    }], db.withRetry, quiet);
    await sql`update answers set refs = ${["wikidata:QUQ"]} where question_id = ${qid} and slug = ${qa.slug}`;
    const submit = async (player: string, inputs: [string, "correct" | "incorrect"][]) => {
      await sql`insert into players (id) values (${player}) on conflict do nothing`;
      const [s] = await sql<{ id: string }[]>`insert into sessions (player_id, mode, rarity_model_id, question_ids) values (${player}, 'unlimited', ${model}, ${inputs.map(() => qid)}) returning id`;
      const [ans] = await sql<{ id: string }[]>`select id from answers where question_id = ${qid} and slug = ${qb.slug}`;
      for (const [i, [input, status]] of inputs.entries()) {
        await sql`insert into submissions (session_id, position, question_id, input, status, answer_id, score, elapsed_ms)
                  values (${s.id}, ${i}, ${qid}, ${input}, ${status}, ${status === "correct" ? ans.id : null}, ${status === "correct" ? 50 : 0}, 1000)`;
      }
    };
    const entry = async (key: string) =>
      (await sql<{ id: string; submission_count: number; player_count: number; validation_status: string; review_status: string }[]>`
        select id::text, submission_count, player_count, validation_status, review_status from answer_submissions where question_id = ${qid} and normalized_answer = ${key}`)[0];
    try {
      await submit(players[0], [["Old Vandelay Square", "incorrect"], ["Frobnicate Gardens", "incorrect"], ["frobnicate  gardens!", "incorrect"], [qb.label_en, "correct"],
                                ["see https://spam.example", "incorrect"], ["Brambleworth Lane", "incorrect"]]);
      await submit(players[1], [["Frobnicate Gardens", "incorrect"], ["Brambleworth Lane", "incorrect"]]);
      const h1 = await uq.harvest(sql, { batch: 3 }, quiet); // several batches
      expect(h1.skipped).toBeGreaterThanOrEqual(1);
      expect(await entry("frobnicategardens")).toMatchObject({ submission_count: 3, player_count: 2, validation_status: "pending", review_status: "open" });
      expect(await entry("seespamexample")).toBeUndefined();
      // Re-running harvest counts nothing twice.
      expect((await uq.harvest(sql, {}, quiet)).scanned).toBe(0);
      expect(await entry("frobnicategardens")).toMatchObject({ submission_count: 3, player_count: 2 });

      // A reviewer has since added "Brambleworth Lane" as an alias: the queue entry closes as a duplicate.
      await sql`insert into answer_aliases (answer_id, question_id, alias, normalized_key, is_label, source)
                select id, question_id, 'Brambleworth Lane', 'brambleworthlane', false, 'appeal' from answers where question_id = ${qid} and slug = ${qb.slug}`;
      const calls: string[] = [];
      const provider = { name: "fake", model: "test-referee", completeJson: async (_s: string, user: string) => {
        calls.push(user);
        return { data: { verdict: "incorrect", accepted: false, canonical_answer: "", matched_answer_id: "", confidence: 0.8, reasoning: "Not in the set.",
                         supporting_sources: [], review_required: true }, inputTokens: 10, outputTokens: 10, model: "test-referee" };
      } };
      const gw = new Gateway(provider, sql, { maxRequestsPerRun: 10, monthlyBudgetUsd: 100 }, "referee");
      const v = await uq.verify(sql, { gateway: gw, minPlayersForAi: 2, questionIds: [qid] }, quiet);
      expect(v).toMatchObject({ duplicate: 1, entity_match: 1 });
      expect(await entry("brambleworthlane")).toMatchObject({ validation_status: "duplicate", review_status: "auto" });
      // Entity match: a former name of the answer's entity → alias added automatically, decision recorded.
      expect(await entry("oldvandelaysquare")).toMatchObject({ validation_status: "entity_match", review_status: "auto" });
      expect(await sql`select source from answer_aliases where question_id = ${qid} and normalized_key = 'oldvandelaysquare'`).toEqual([{ source: "entity" }]);
      // Unresolved, typed by 2 players → one AI pre-screen, advisory; the entry stays open for a person.
      const frob = await entry("frobnicategardens");
      expect(frob).toMatchObject({ validation_status: "pending", review_status: "open" });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain('"submitted_answer": "Frobnicate Gardens"');
      expect(await sql`select reviewer, decision from answer_reviews where answer_submission_id = ${frob.id}`).toEqual([{ reviewer: "ai:test-referee", decision: "incorrect" }]);
      await uq.verify(sql, { gateway: gw, minPlayersForAi: 2, questionIds: [qid] }, quiet);
      expect(calls).toHaveLength(1); // same question version: not sent again

      // Human decisions.
      expect(await uq.decide(sql, Number(frob.id), "valid", "tester")).toBe("need_answer");
      expect(await uq.decide(sql, Number(frob.id), "valid_missing", "tester")).toBe("need_name");
      expect(await uq.decide(sql, Number(frob.id), "valid", "tester", { answerSlug: qb.slug })).toBe("ok");
      expect(await uq.decide(sql, Number(frob.id), "incorrect", "tester")).toBe("not_open");
      expect(await entry("frobnicategardens")).toMatchObject({ validation_status: "accepted", review_status: "reviewed" });
      await submit(players[2], [["Quuxworth Fields", "incorrect"]]);
      await uq.harvest(sql, {}, quiet);
      const quux = await entry("quuxworthfields");
      expect(await uq.decide(sql, Number(quux.id), "valid_missing", "tester", { canonical: "Quuxworth Fields", note: "Listed in the borough register." })).toBe("ok");
      expect((await uq.missingAnswers(sql)).find((r) => r.question_id === qid)).toMatchObject({ input: "Quuxworth Fields", canonical: "Quuxworth Fields", reviewer: "admin:tester", players: 1 });
      // A second identical input later is counted on the decided entry, not re-queued.
      await submit(players[1], [["Frobnicate Gardens", "incorrect"]]);
      await uq.harvest(sql, {}, quiet);
      expect(await entry("frobnicategardens")).toMatchObject({ submission_count: 4, player_count: 2, review_status: "reviewed" });

      // Reviewed and entity aliases survive a reseed, and the game accepts them.
      await db.seed(sql, quiet);
      expect((await sql`select source from answer_aliases where question_id = ${qid} and source in ('review', 'entity') order by source`).map((r) => r.source)).toEqual(["entity", "review"]);
      delete g.__mlBank;
      const { validateLocal } = await import("@/lib/game/validate");
      expect(validateLocal((await m.bank.getBank()).get(qid), "Frobnicate Gardens")).toEqual({ outcome: "accepted", stage: "exact", answerId: qb.slug });
    } finally {
      await sql`update answers set refs = ${qa.refs} where question_id = ${qid} and slug = ${qa.slug}`;
      await sql`delete from answer_aliases where question_id = ${qid} and (source in ('review', 'entity') or normalized_key = 'brambleworthlane')`;
      await sql`delete from answer_submissions where question_id = ${qid}`;
      await sql`delete from players where id = any(${players})`;
      await sql`delete from ai_usage where model = 'test-referee'`;
      await sql`delete from entities where external_id = 'wikidata:QUQ'`;
      delete g.__mlBank;
    }
  });

  it("play statistics: distinct players per question and answer, observed difficulty only with enough players", async () => {
    const { loadPlayCounts, difficultyReport } = await import("../../src/lib/server/play-stats.ts");
    const { DIFFICULTY_CONFIG } = await import("../../src/lib/game/difficulty.ts");
    const [{ id: qid }] = await sql<{ id: string }[]>`select id from questions where review_status = 'approved' and to_jsonb(questions) ->> 'difficulty' = 'hard' order by id limit 1`;
    const [ans] = await sql<{ id: string; slug: string }[]>`select id::text, slug from answers where question_id = ${qid} order by slug limit 1`;
    const [{ id: model }] = await sql<{ id: string }[]>`select id from rarity_models limit 1`;
    const n = DIFFICULTY_CONFIG.observed.minPlayers;
    const ids = Array.from({ length: n }, (_, i) => `dddddddd-dddd-4ddd-8ddd-${String(i).padStart(12, "0")}`);
    const before = (await loadPlayCounts(sql, [qid])).get(qid) ?? { playersTried: 0, playersCorrect: 0, bySlug: {} };
    try {
      for (const [i, p] of ids.entries()) {
        await sql`insert into players (id) values (${p})`;
        const correct = i < n * 0.8; // 80% find an answer → plays easy
        // Two sessions for the first player: still one player.
        for (let k = 0; k < (i === 0 ? 2 : 1); k++) {
          const [s] = await sql<{ id: string }[]>`insert into sessions (player_id, mode, rarity_model_id, question_ids) values (${p}, 'unlimited', ${model}, ${[qid]}) returning id`;
          await sql`insert into submissions (session_id, position, question_id, input, status, answer_id, score, elapsed_ms)
                    values (${s.id}, 0, ${qid}, 'x', ${correct ? "correct" : "incorrect"}, ${correct ? ans.id : null}, ${correct ? 50 : 0}, 1000)`;
        }
      }
      await sql`insert into answer_stats (answer_id, question_id, correct_count, players) values (${ans.id}, ${qid}, ${n * 0.8}, ${n * 0.8})
                on conflict (answer_id) do update set players = answer_stats.players + excluded.players`;
      const c = (await loadPlayCounts(sql, [qid])).get(qid)!;
      expect(c.playersTried - before.playersTried).toBe(n);
      expect(c.playersCorrect - before.playersCorrect).toBe(n * 0.8);
      expect(c.bySlug[ans.slug] - (before.bySlug[ans.slug] ?? 0)).toBe(n * 0.8);
      if (before.playersTried === 0) {
        const row = (await difficultyReport(sql)).find((r) => r.questionId === qid)!;
        expect(row).toMatchObject({ editorial: "hard", observed: { level: "easy", players: n }, gap: 2 });
      }
    } finally {
      await sql`delete from players where id = any(${ids})`;
      await sql`update answer_stats set players = players - ${n * 0.8} where answer_id = ${ans.id}`;
    }
  });

  it("admin console: dashboard, edits and merges that survive a reseed, ingestion requests, link decisions, AI settings", async () => {
    const db = await import("../../scripts/db.ts");
    const ing = await import("../../scripts/ingest.ts");
    const c = await import("@/lib/server/admin-console");
    const llm = await import("@/lib/server/llm");
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const quiet = () => {};
    const P = "0adc0adc-0adc-4adc-8adc-0adc0adc0adc";

    // Dashboard.
    const d = await c.dashboard(sql);
    const [{ n }] = await sql<{ n: number }[]>`select count(*)::int as n from questions`;
    expect(d.totals.questions).toBe(n);
    expect(d.totals.approved).toBeGreaterThan(0);
    expect(d.categories.reduce((s, x) => s + x.total, 0)).toBe(n);
    expect(d.sources.map((x) => x.id)).toContain("wikidata");

    // Question edit: validated, stale-checked, keeps the review status, re-applied after a reseed; the file wins once it changes.
    const [q] = await sql<{ id: string; prompt_fr: string; content_hash: string }[]>`
      select id, prompt_fr, content_hash from questions where review_status = 'approved' and generator is null order by id limit 1`;
    const fields = { prompt_fr: `${q.prompt_fr} (révisé)` };
    expect((await c.editQuestion(sql, q.id, fields, "tester", "wrong-hash", "")).result).toBe("stale");
    expect((await c.editQuestion(sql, q.id, { explanation_en: "Because." }, "tester", q.content_hash, "")).result).toBe("invalid");
    expect((await c.editQuestion(sql, q.id, { prompt_fr: q.prompt_fr }, "tester", q.content_hash, "")).result).toBe("unchanged");
    expect((await c.editQuestion(sql, q.id, fields, "tester", q.content_hash, "typo")).result).toBe("ok");
    const after = async () => (await sql<{ prompt_fr: string; review_status: string; content_hash: string }[]>`
      select prompt_fr, review_status, content_hash from questions where id = ${q.id}`)[0];
    expect(await after()).toMatchObject({ prompt_fr: fields.prompt_fr, review_status: "approved" });
    await db.seed(sql, quiet);
    const reseeded = await after();
    expect(reseeded).toMatchObject({ prompt_fr: fields.prompt_fr, review_status: "approved" });
    expect((await c.questionExtras(sql, q.id, reseeded.content_hash)).edits[0]).toMatchObject({ reviewer: "tester", current: true });
    // A second edit builds on the same file version.
    expect((await c.editQuestion(sql, q.id, { ...fields, difficulty: "hard" }, "tester", reseeded.content_hash, "")).result).toBe("ok");
    expect((await sql`select base_hash from question_edits where question_id = ${q.id}`).map((r) => r.base_hash)).toEqual([q.content_hash, q.content_hash]);
    // The question file changed (simulated by moving the edits' base): the file wins.
    await sql`update question_edits set base_hash = 'old-file-version' where question_id = ${q.id}`;
    await db.seed(sql, quiet);
    expect(await after()).toMatchObject({ prompt_fr: q.prompt_fr, content_hash: q.content_hash });
    await sql`delete from question_edits where question_id = ${q.id}`;
    await sql`delete from question_reviews where question_id = ${q.id} and reviewer = 'tester'`;
    await db.seed(sql, quiet);

    // Merge duplicate answers: names become aliases, history moves, distinct players recomputed, survives a reseed.
    const [mq] = await sql<{ question_id: string }[]>`select question_id from answers group by question_id having count(*) >= 5 order by question_id desc limit 1`;
    const [a, b] = await sql<{ id: string; slug: string; label_en: string }[]>`
      select id::text, slug, label_en from answers where question_id = ${mq.question_id} order by slug limit 2`;
    const [{ id: model }] = await sql<{ id: string }[]>`select id from rarity_models limit 1`;
    await sql`insert into players (id) values (${P})`;
    try {
      const [s1] = await sql<{ id: string }[]>`insert into sessions (player_id, mode, rarity_model_id, question_ids) values (${P}, 'unlimited', ${model}, ${[mq.question_id]}) returning id`;
      await sql`insert into submissions (session_id, position, question_id, input, status, answer_id, score, elapsed_ms) values (${s1.id}, 0, ${mq.question_id}, ${b.label_en}, 'correct', ${b.id}, 50, 1000)`;
      await sql`insert into answer_players (answer_id, player_id) values (${b.id}, ${P}), (${a.id}, ${P})`;
      await sql`insert into answer_stats (answer_id, question_id, correct_count, players) values (${b.id}, ${mq.question_id}, 1, 1), (${a.id}, ${mq.question_id}, 1, 1)
                on conflict (answer_id) do update set correct_count = answer_stats.correct_count + 1, players = answer_stats.players + 1`;
      const [before] = await sql<{ c: number }[]>`select coalesce(sum(correct_count), 0)::int as c from answer_stats where answer_id in (${a.id}, ${b.id})`;
      expect(await c.mergeAnswers(sql, mq.question_id, a.slug, a.slug, "tester", "")).toBe("same");
      expect(await c.mergeAnswers(sql, mq.question_id, b.slug, "nope", "tester", "")).toBe("bad_answer");
      expect(await c.mergeAnswers(sql, mq.question_id, b.slug, a.slug, "tester", "same station")).toBe("ok");
      expect(await sql`select 1 from answers where id = ${b.id}`).toHaveLength(0);
      expect(await sql`select answer_id::text from submissions where session_id = ${s1.id}`).toEqual([{ answer_id: a.id }]);
      const [st] = await sql<{ correct_count: number; players: number }[]>`select correct_count, players from answer_stats where answer_id = ${a.id}`;
      expect(st.correct_count).toBe(before.c);
      expect(st.players).toBe((await sql`select 1 from answer_players where answer_id = ${a.id}`).length); // the player who gave both counts once
      delete g.__mlBank;
      const { validateLocal } = await import("@/lib/game/validate");
      expect(validateLocal((await m.bank.getBank()).get(mq.question_id), b.label_en)).toMatchObject({ outcome: "accepted", answerId: a.slug });
      await db.seed(sql, quiet);
      expect(await sql`select 1 from answers where question_id = ${mq.question_id} and slug = ${b.slug}`).toHaveLength(0);
      expect((await sql`select source from answer_aliases where question_id = ${mq.question_id} and alias = ${b.label_en}`)[0]).toEqual({ source: "merge" });
      expect(await c.mergeAnswers(sql, mq.question_id, b.slug, a.slug, "tester", "")).toBe("bad_answer"); // already gone
    } finally {
      await sql`delete from players where id = ${P}`;
      await sql`delete from answer_merges where question_id = ${mq.question_id}`;
      await sql`delete from answer_stats where answer_id in (select id from answers where question_id = ${mq.question_id})`;
      await db.seed(sql, quiet);
      delete g.__mlBank;
    }
    expect(await sql`select 1 from answers where question_id = ${mq.question_id} and slug = ${b.slug}`).toHaveLength(1);

    // Ingestion requests are queued, de-duplicated, and fulfilled by the next ingest of that source.
    expect(await c.requestIngestion(sql, "nope", "tester", "full")).toBe("not_found");
    expect(await c.requestIngestion(sql, "wikidata", "tester", "incremental")).toBe("ok");
    expect(await c.requestIngestion(sql, "wikidata", "tester", "full")).toBe("already_queued");
    expect((await c.sourceHealth(sql)).find((x) => x.id === "wikidata")?.queued).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), "ml-ingest-"));
    writeFileSync(join(dir, "wikidata.jsonl"), JSON.stringify({
      content_hash: "adm1", record: { source_id: "wikidata", external_id: "wikidata:QADM", source_url: "https://example.org/QADM", retrieved_at: "2026-11-30", metadata: {} },
      entity: { external_id: "wikidata:QADM", canonical_name: "Admin Test Hall", name_en: "Admin Test Hall", name_fr: null, entity_type: "place", lat: null, lon: null, description: null, aliases: [], relations: [] },
    }) + "\n");
    await ing.ingest(sql, db.withRetry, quiet, ["--queued"], dir);
    const [req] = await sql<{ status: string; stats: { fulfilled_by?: number } }[]>`
      select status, stats from ingestion_jobs where source_id = 'wikidata' and triggered_by = 'admin:tester'`;
    expect(req.status).toBe("succeeded");
    expect(req.stats.fulfilled_by).toBeGreaterThan(0);

    // Duplicate-entity decisions.
    const ents = await sql<{ id: string }[]>`insert into entities (external_id, canonical_name, entity_type) values ('test:DUP1', 'Dup Hall', 'place'), ('test:DUP2', 'Dup Hall', 'place') returning id::text`;
    const [link] = await sql<{ id: string }[]>`insert into entity_links (entity_a, entity_b, method, status) values (${ents[0].id}, ${ents[1].id}, 'name_nearby', 'candidate') returning id::text`;
    expect((await c.linkCandidates(sql)).value.map((l) => l.id)).toContain(link.id);
    expect(await c.decideLink(sql, Number(link.id), "rejected", "tester")).toBe("ok");
    expect(await c.decideLink(sql, Number(link.id), "confirmed", "tester")).toBe("not_found");
    expect((await sql`select status, reviewed_by from entity_links where id = ${link.id}`)[0]).toEqual({ status: "rejected", reviewed_by: "admin:tester" });

    // AI settings override the environment, but never turn AI on without a key; unknown models are refused.
    expect(await c.saveAiSettings(sql, { enabled: true, model: "made-up", effort: null, monthlyBudgetUsd: null, maxRequestsPerRun: null, minPlayers: null }, "tester")).toBe("bad_model");
    expect(await c.saveAiSettings(sql, { enabled: true, model: "claude-haiku-5-5", effort: "low", monthlyBudgetUsd: 2.5, maxRequestsPerRun: 10, minPlayers: 3 }, "tester")).toBe("ok");
    expect(await llm.effectiveAiConfig(sql, {})).toMatchObject({ enabled: false, hasKey: false, model: "claude-haiku-5-5", monthlyBudgetUsd: 2.5, maxRequestsPerRun: 10, minPlayers: 3 });
    expect((await llm.effectiveAiConfig(sql, { ANTHROPIC_API_KEY: "k" })).enabled).toBe(true);
    await c.saveAiSettings(sql, { enabled: false, model: null, effort: null, monthlyBudgetUsd: null, maxRequestsPerRun: null, minPlayers: null }, "tester");
    expect(await llm.effectiveAiConfig(sql, { ANTHROPIC_API_KEY: "k", AI_MODEL: "claude-opus-5-5" })).toMatchObject({ enabled: false, model: "claude-opus-5-5", minPlayers: 2 });
    expect(await llm.gatewayFor(sql, "referee", { ANTHROPIC_API_KEY: "k" })).toBeNull();
    const view = await c.aiView(sql);
    expect(JSON.stringify(view)).not.toContain('"k"'); // the key is never part of what the page gets
    expect(view.settings?.updated_by).toBe("admin:tester");

    await sql`delete from ai_settings`;
    await sql`delete from entities where external_id in ('test:DUP1', 'test:DUP2', 'wikidata:QADM')`;
    await sql`delete from ingestion_jobs where triggered_by = 'admin:tester'`;
  }, 60_000); // five full reseeds

  it("live game: stage 4 recognizes a former name from the entity tables; dailies avoid recent dailies' questions", async () => {
    const ing = await import("../../scripts/ingest.ts");
    const db = await import("../../scripts/db.ts");
    const PL = "5e5e5e5e-5e5e-4e5e-8e5e-5e5e5e5e5e5e";
    const e = m.engine.createEngine({ store: m.store.createPostgresStore(sql, m.bank.getBank), now }); // default lookup: this database
    const s = await e.start(PL, "unlimited");
    const { question } = await e.serve(s.id, PL);
    t += 2000;
    const q = (await m.bank.getBank()).get(question!.id);
    const answer = q.answers[0];
    const [row] = await sql<{ refs: string[] }[]>`select refs from answers where question_id = ${q.id} and slug = ${answer.id}`;
    await ing.ingestSource(sql, "wikidata", [{
      content_hash: "live1", record: { source_id: "wikidata", external_id: "wikidata:QLIVE", source_url: "https://example.org/QLIVE", retrieved_at: "2026-11-30", metadata: {} },
      entity: { external_id: "wikidata:QLIVE", canonical_name: answer.en, name_en: answer.en, name_fr: null, entity_type: "place", lat: null, lon: null, description: null,
                aliases: [{ alias: "Qwolfington Former Name", alias_type: "historical", language: null }], relations: [] },
    }], db.withRetry, () => {});
    try {
      expect((await e.check(s.id, PL, 0, "Qwolfington Former Name")).view.status).toBe("none"); // not linked to the answer yet
      await sql`update answers set refs = ${[...row.refs, "wikidata:QLIVE"]} where question_id = ${q.id} and slug = ${answer.id}`;
      expect((await e.check(s.id, PL, 0, "Qwolfington Former Name")).view.status).toBe("none"); // same input: the stored check stands
      const v = await e.check(s.id, PL, 0, "Qwolfington Former Name!!");
      expect(v.view.status).toBe("none"); // same key → idempotent
      // A new input (different key) is looked up and recognized.
      const v2 = await e.check(s.id, PL, 0, "Qwolfington Former");
      expect(v2.view.status).toBe("none");
      await sql`insert into entity_aliases (entity_id, alias, normalized_alias, alias_type) select id, 'Qwolfington Old', 'qwolfingtonold', 'historical' from entities where external_id = 'wikidata:QLIVE'`;
      const v3 = await e.check(s.id, PL, 0, "Qwolfington Old");
      expect(v3.view).toMatchObject({ status: "match", candidates: [{ en: answer.en }] });
      const { result } = await e.submit(s.id, PL, 0, "Qwolfington Old");
      expect(result).toMatchObject({ status: "correct", answerId: answer.id });
    } finally {
      await sql`update answers set refs = ${row.refs} where question_id = ${q.id} and slug = ${answer.id}`;
      await sql`delete from entities where external_id = 'wikidata:QLIVE'`;
    }

    // Dailies: two consecutive days share no question; the store reads previous dailies in date order.
    const store = m.store.createPostgresStore(sql, m.bank.getBank);
    const d1 = await m.engine.createEngine({ store, now: () => Date.parse("2027-01-10T15:00:00Z") }).start(PL, "daily");
    const d2 = await m.engine.createEngine({ store, now: () => Date.parse("2027-01-11T15:00:00Z") }).start(PL, "daily");
    expect(d2.questionIds.some((id) => d1.questionIds.includes(id))).toBe(false);
    expect((await store.recentDailyQuestionIds("2027-01-12", 1))).toEqual(d2.questionIds);
    await sql`delete from players where id = ${PL}`;
    await sql`delete from daily_challenges where date_key in ('2027-01-10', '2027-01-11')`;
  });

  it("operations check: reads the real schema without writing, and flags a failed source and a stalled worker", async () => {
    const { readdirSync } = await import("node:fs");
    const ops = await import("../../src/lib/server/ops-health.ts");
    const files = readdirSync("supabase/migrations").filter((f) => f.endsWith(".sql"));
    const before = await ops.collect(sql, files, {});
    expect(before.migrations.applied).toEqual([...files].sort());
    expect(before.questions.approved).toBeGreaterThan(7);
    expect(before.sources).not.toBe("missing");
    const [{ n: jobsBefore }] = await sql<{ n: number }[]>`select count(*)::int as n from ingestion_jobs`;

    const [{ id }] = await sql<{ id: string }[]>`
      insert into ingestion_jobs (source_id, job_type, status, triggered_by, finished_at, error)
      values ('osm', 'incremental', 'failed', 'test', now(), 'overpass timeout') returning id::text`;
    const PL = "0b5c0b5c-0b5c-4b5c-8b5c-0b5c0b5c0b5c";
    await sql`insert into players (id) values (${PL})`;
    const [sess] = await sql<{ id: string }[]>`
      insert into sessions (player_id, mode, rarity_model_id, question_ids, created_at)
      select ${PL}, 'unlimited', (select id from rarity_models limit 1), array[id], now() - interval '5 days'
      from questions where review_status = 'approved' order by id limit 1 returning id`;
    const [{ qid }] = await sql<{ qid: string }[]>`select question_ids[1] as qid from sessions where id = ${sess.id}`;
    await sql`insert into worker_state (name, last_id) values ('harvest', 0) on conflict (name) do nothing`;
    const [{ last }] = await sql<{ last: string }[]>`select last_id::text as last from worker_state where name = 'harvest'`;
    await sql`insert into submissions (session_id, position, question_id, input, status, score, elapsed_ms, created_at)
              values (${sess.id}, 0, ${qid}, 'zzz never read', 'incorrect', 0, 1000, now() - interval '5 days')`;
    try {
      const f = ops.assess(await ops.collect(sql, files, {}));
      expect(f).toContainEqual(expect.objectContaining({ level: "error", area: "sources", message: expect.stringContaining("osm") }));
      expect(f).toContainEqual(expect.objectContaining({ level: "warn", area: "ingestion", message: expect.stringContaining("overpass timeout") }));
      expect(f).toContainEqual(expect.objectContaining({ level: "error", area: "unknown answers" }));
      // A pending migration file is reported; nothing is applied.
      const g = ops.assess(await ops.collect(sql, [...files, "29991231000000_future.sql"], {}));
      expect(g).toContainEqual(expect.objectContaining({ level: "warn", area: "schema", message: expect.stringContaining("29991231000000_future.sql") }));
      const [{ n: jobsAfter }] = await sql<{ n: number }[]>`select count(*)::int as n from ingestion_jobs`;
      expect(jobsAfter).toBe(jobsBefore + 1); // only the row this test inserted
    } finally {
      await sql`delete from ingestion_jobs where id = ${id}`;
      await sql`update worker_state set last_id = ${last} where name = 'harvest'`;
      await sql`delete from players where id = ${PL}`;
    }
  });
});
