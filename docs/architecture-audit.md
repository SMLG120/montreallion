# Montréallion — architecture audit (Montréallion 2.0, step 1)

Audited 2026-11-30 at commit `27269ae` (main), from the repository, the local migrated test database and the production Neon database. Every count below was measured, not assumed.

## 1. Summary

Montréallion is already a working, deployed, data-driven trivia game: a Next.js app on Vercel, a Neon Postgres database, a Python ETL that builds questions from open data with source provenance, a deterministic multi-stage answer matcher, rarity scoring and an admin review console. Most of the 2.0 brief extends this foundation rather than replacing it.

The main gaps against the brief are: no first-class **entity layer** (answers carry entity ids in `refs`, but there is no `entities` table, relationship graph or cross-source deduplication), no **LLM** anywhere (generation and verification are rule-based), no **job tracking** for ingestion or generation, no **scheduled automation** beyond CI, no question **explanations**, and fewer **categories** (10 defined, 7 listed on the homepage) than the 18 targeted.

## 2. Current technology stack

| Layer | Technology (measured) |
|---|---|
| Frontend | Next.js 16.4.6 (App Router, React Server Components), React 19.3, TypeScript, Tailwind CSS v4, shadcn / Base UI components, motion, lucide icons |
| 3D / maps | three 0.187 + @react-three/fiber (Mount Royal climb), maplibre-gl 6.17 (map page) |
| API | Next.js route handlers (`src/app/api/**/route.ts`), Node.js runtime on Vercel Fluid Compute; zod validation |
| Database | **Neon Postgres** (not Supabase). Accessed with `postgres` (postgres.js) 4.1. Migrations are plain SQL in `supabase/migrations/` (the folder name is historical), applied by `scripts/db.ts migrate` and tracked in `app_migrations` |
| Auth | **Neon Auth** (`@neon/auth` 0.8.2, email one-time code) for accounts; anonymous players identified by a signed cookie; admin console behind `ADMIN_TOKEN` (server-side check) |
| ETL | Python 3, standard library only (`etl/montreallion_etl`, ~4,500 lines). Connectors: Wikidata SPARQL, Wikipedia, Montréal open data (CKAN), STM GTFS, OpenStreetMap |
| Tests | Vitest (unit 22 files, integration `test:db` against local Postgres), Playwright (desktop, mobile, WebGL projects), Python unittest for the ETL, TS/Python normalizer parity fixtures |
| CI / deploy | GitHub Actions `ci` (Postgres 17 service; typecheck, lint, unit, db, ETL tests). Vercel Git integration: pushes to `main` deploy to production |
| Package manager | npm 11 (`packageManager` pinned), Node from `.nvmrc` |

Environment variables in use: `DATABASE_URL` / `POSTGRES_URL` / `POSTGRES_URL_NON_POOLING`, `DATABASE_POOL_MAX`, `ADMIN_TOKEN`, `RATE_LIMIT_SALT`, `NEON_AUTH_BASE_URL`, `NEON_AUTH_COOKIE_SECRET`, `AUTH_DEV_BACKEND`, `REQUIRE_PROD_CONFIG`, plus Vercel-provided `VERCEL`, `VERCEL_GIT_COMMIT_SHA`, and `SMOKE_URL` for smoke tests. Validated in `src/lib/server/env.ts`. No AI provider keys exist.

## 3. Current database schema

20 tables, all with row-level security enabled (the app connects as the owner role; client roles get no grants). Extensions: `plpgsql`, `pgcrypto` (no `pg_trgm` yet).

| Area | Tables (columns abridged) |
|---|---|
| Content | `categories` (id, label_en/fr, sort) · `questions` (id, category_id, scope, prompt_en/fr, eligibility_en/fr, verification, review_status, ambiguous_keys, bank_version, version, est_basis, generator jsonb, content_hash, difficulty, answer_type) · `answers` (id, question_id, slug, label_en/fr, est_weight, refs text[]) · `answer_aliases` (answer_id, question_id, alias, normalized_key **unique per question**, is_label, source seed/appeal) |
| Provenance | `sources` (title, url **unique**, license, retrieved) · `question_sources` |
| Review | `question_reviews` (status, reviewer, note, content_hash) · `appeals` (player appeals of rejected answers; resolution alias/noted/rejected) |
| Gameplay | `players` · `sessions` (mode, date_key, question_ids, current_index, precheck jsonb, totals) · `submissions` (input, status, answer_id, matched_by, score, tier, rarity_basis) · `daily_challenges` (frozen question ids + score snapshot per day) · `party_rooms` (jsonb state) |
| Rarity | `rarity_models` · `answer_stats` · `answer_players` (distinct players per answer) · `question_stats` |
| Accounts | `account_players` (links guest players to an auth user) · `account_profiles` (display name, avatar appearance jsonb; owner-only RLS through a restricted role) |
| Ops | `rate_limits` (shared fixed window) · `app_migrations` |

Production (Neon, measured 2026-11-26 after the last seed): 345 approved, 12 in review, 14 rejected questions; 21,153 answers.

## 4. Question bank (verified against the repository)

The brief's baseline (≈228: transit 29, boroughs 3, parks 34, food 97, history 22, festivals 39, sports 4) **was correct before content review #3** — it is the sum of the listed homepage categories; the true total was 230 (universities 1 and winter 1 are hidden below the 3-question minimum). Today:

| Category | Approved | In review |
|---|---|---|
| transit | 35 | 0 |
| boroughs | 74 | 0 |
| parks | 34 | 0 |
| food | 103 | 4 |
| history | 32 | 6 |
| festivals | 41 | 2 |
| sports | 24 | 0 |
| universities | 1 | 0 |
| winter | 1 | 0 |
| slang | 0 | 0 |
| **total** | **345** | **12** |

- Approved answers: 19,614 (13,870 extra aliases; 1,341 with a French label; 12,577 with an external id such as `wikidata:Q…` or `gtfs:STATION_…`).
- Difficulty (approved): easy 35 / medium 180 / hard 130 — far from the 40/40/20 target.
- 94 distinct cited sources. Licences: CC0 (Wikidata), CC BY 4.0 (Ville de Montréal, STM), ODbL (OpenStreetMap), CC BY-SA facts (Wikipedia), 5 "reference only".
- 330 of 345 approved questions are generated by 29 ETL templates; 15 are hand-written seed questions. None has an explanation.

## 5. How the game works today

- **Question source.** `bank.ts` loads approved questions from Postgres (5-minute in-memory cache) or, without a database, from the bank JSON files. Generated questions stay `in_review` until a human approval pinned to the content hash exists in `etl/review/decisions.json` or the admin console.
- **Daily challenge.** 7 questions per day (`America/Toronto` day), chosen deterministically from the date (`daily.ts`): 40/40/20 difficulty quota, one per category, no near-duplicate answer sets, rules relaxed in order when the pool can't fit them. The chosen ids and score snapshot are frozen in `daily_challenges`. One Daily session per player per day (unique index) — this is the "cooldown": the Daily locks after play until midnight.
- **Unlimited mode.** Random 7-question rides, optionally filtered by category or difficulty (≥ 3 questions required), avoiding questions from the player's last 4 sessions.
- **Timing.** Server-side: 25 s per question, 1.5 s network grace, 6 s confirmation grace; late answers score 0.
- **Answer acceptance** (`match.ts`, deterministic, no network): normalize (accents, case, punctuation, apostrophes, dashes, Saint/St, abbreviations; byte-identical TS/Python normalizers) → exact label/alias → unique surname for people questions → bounded fuzzy (transposition distance, long names only). A **double-check** step shows "Exact / Match found / Possible match / No verified match" before the player commits; candidates (max 3) are held server-side and confirmed by index, with at most 3 distinct checks per question (anti-enumeration). Unknown answers are scored incorrect; players can **appeal**, and an admin can accept the input as a new alias.
- **Scoring.** Rarity per answer: estimated model (`score = 100 − 90 × est / max est`, from editor/ETL weights such as Wikipedia sitelinks), blending into an observed model from distinct-player counts once ≥ 30 players answered (prior weight 20). Tiers legend / gem / expert / regular / tourist. Daily scores are frozen per day.
- **Progression.** Total score per ride, daily leaderboard (SQL ranking with ties), streaks, Mount Royal 3D climb visualising the ride, party rooms (multiplayer via polled jsonb state).
- **Accounts and avatars.** Optional sign-in (email code via Neon Auth) links guest history to an account; profile with display name and a character appearance (jsonb) used by the 3D climber.
- **Admin.** `/admin` (token login): question review queue with source links and content-hash-pinned approvals, appeals queue, display-name moderation; reviews export back to the ETL decisions file.

## 6. API endpoints

| Route | Purpose |
|---|---|
| `POST /api/game` | start a Daily / Unlimited ride (category, difficulty); `GET` peek at today's state |
| `GET /api/game/[id]`, `POST …/next` | session state, serve next question |
| `POST /api/game/[id]/check` | double-check an input (no scoring) |
| `POST /api/game/[id]/answer` | submit / confirm an answer (server scoring) |
| `GET /api/game/[id]/map` | answer locations for the results map |
| `/api/party`, `/api/party/[code]` | party rooms |
| `/api/leaderboard`, `/api/player`, `/api/me` | leaderboard, display name, current player/account |
| `/api/appeals` | player appeals |
| `/api/auth/{login,verify,logout,dev-code}` | email-code sign-in (dev backend locally) |
| `/api/health` | health check with commit sha |

All mutating routes are rate-limited per client (Postgres fixed window), validate bodies with zod and never return answer lists before the answer is final.

## 7. Reuse vs improve

| Keep as is | Improve / extend |
|---|---|
| Next.js app, design system, game engine, timers, scoring, accounts, avatars, party, 3D climb, map | Add an **entities** layer with relationships and cross-source dedup (today ids live only in `answers.refs`) |
| Deterministic matcher + double-check + anti-enumeration | Add **pg_trgm** candidate search only where it helps (admin dedup, unknown-answer lookups) — the in-memory matcher is already fast |
| ETL connectors (Wikidata, Wikipedia, CKAN, GTFS, OSM), content-hash review gating, provenance, licences | Track **ingestion / generation jobs**, make them schedulable, add incremental sync |
| Review console, appeals | Extend into an **unknown-answer queue** (all unknown submissions, not just appealed ones) with evidence and optional AI pre-screening |
| Rarity model (estimated → observed) | Expose rarity basis in admin; add explanations; expand categories and easy questions |

## 8. Technical debt and risks found

1. **The migrations folder is named `supabase/` but the project runs on Neon.** Harmless, but misleading against a brief that assumes Supabase.
2. **Seed path fragility (fixed, uncommitted):** the old seed wrote the generated bank in one 25-minute transaction and failed three times on network drops; `scripts/db.ts` now commits per question with retries and batched inserts (Neon seed 352 s).
3. **ETL cold build ≈ 40 min** (Wikidata rate limit ≈ 1 query/min); fine for scheduled jobs, too slow for interactive use.
4. **Difficulty imbalance** (10% easy) and **thin categories** (universities 1, winter 1, slang 0).
5. **No explanations** on any question.
6. **Admin auth is a single shared token**, not per-user roles. Adequate for one reviewer; weak for a team.
7. **No LLM budget / provider infrastructure** — any AI feature starts from zero and needs credentials.
8. An uncommitted, unrelated "sign-up character save fix" sits in the working tree (4 files); it must stay out of 2.0 commits until approved.

## 9. Proposed architecture (summary — details in `target-architecture.md`)

Extend in place: keep Next.js + Neon + the Python ETL. Add (additively, by new migrations) `entities`, `entity_aliases`, `entity_relationships`, `source_records`, `ingestion_jobs`, `generation_jobs`, `answer_submissions` (unknown-answer queue) and `ai_usage`; add `explanation_en/fr` and `last_verified_at` to questions; enable `pg_trgm`. Grow the ETL into the data engine (connectors → normalize → dedup → entities → templates/LLM drafts → validation → review). Add a provider-independent LLM client used only offline/asynchronously (generation drafts, unknown-answer pre-screening, explanations), never on the request path and never as the sole reason to accept an answer.

## 10. Migration strategy

1. Additive migrations only (new tables/columns, `if not exists`, no renames or drops); the existing game schema keeps working at every step. Brief column names (e.g. `question_text_en`) map onto existing ones (`prompt_en`) in documentation rather than by renaming live columns.
2. Backfill entities from existing answer `refs` and ETL caches; link answers to entities with a nullable foreign key.
3. Ship each step behind tests (`npm run check`, `test:db`, Playwright) before pushing to `main`; seed Neon only on explicit approval.
4. Scheduled jobs write to the repository (pull requests with regenerated bank files and reports) or to review queues — never auto-approve or auto-seed production.

## 11. Risks and implementation priorities

| Priority | Item | Risk if skipped |
|---|---|---|
| 1 | Entity layer + dedup + source records | AI/generation work has nothing reliable to ground on |
| 2 | Unknown-answer queue (deterministic first) | Valid missing answers keep scoring 0; appeals stay the only path |
| 3 | Categories, easy questions, explanations | Variety and onboarding stay weak |
| 4 | LLM abstraction + budgets (needs a provider decision and key) | — |
| 5 | AI-assisted generation and pre-screening | Must not publish unverified facts |
| 6 | Scheduled ingestion / quality reports | Data goes stale |
| 7 | 5-level difficulty | Conflicts with the 3-level system just shipped; needs a decision |

Key risks: publishing AI-hallucinated answers (mitigated by evidence + human approval), LLM cost (budgets, offline only), external API limits and licences (caching, throttling, attribution), and accidental production data changes (additive migrations, no automatic seeding).
