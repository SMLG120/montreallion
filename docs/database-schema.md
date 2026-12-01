# Database schema

Neon Postgres. Migrations: `supabase/migrations/*.sql` (folder name is historical), applied in name order by `npm run db:migrate` and tracked in `app_migrations`. All migrations are additive and re-runnable; none drops or truncates data (enforced by `tests/unit/phase-l.test.ts`).

Every table has row-level security enabled with no policies and no grants for client roles: the app reads and writes as the owner from server code only. The one exception is `account_profiles`, reached through the restricted `montreallion_account` role with owner-only policies.

## Content

| Table | Purpose | Key constraints |
|---|---|---|
| `categories` | Category ids and EN/FR labels | pk `id` |
| `questions` | Prompt and eligibility (EN/FR), scope, `review_status` (in_review / approved / rejected), `difficulty` (easy / medium / hard), `answer_type` (person), `question_type`, `explanation_en/fr`, `last_verified_at`, ETL `generator` and `content_hash` | pk `id` (text); full-text index on prompts |
| `answers` | Accepted answers: `label_en/fr`, `est_weight` (estimated rarity input), `refs` (external ids), `entity_id` | unique `(question_id, slug)` |
| `answer_aliases` | Every accepted form of an answer: `normalized_key`, `is_label`, `source` (seed / appeal), `language` | unique `(question_id, normalized_key)` — one form can never point at two answers; trigram index |
| `sources`, `question_sources` | Cited sources (title, url, licence, retrieval date) per question | unique `url` |
| `question_reviews` | Admin approvals / rejections pinned to the content hash | — |

## Knowledge engine (migration `20261130000001`)

| Table | Purpose | Key constraints |
|---|---|---|
| `data_sources` | One row per connector (Wikidata, Wikipedia, Montréal open data, OSM, STM GTFS) with licence and attribution | pk slug |
| `source_records` | One fetched record per source and external id; `content_hash` for incremental sync; raw `metadata` | unique `(source_id, external_id)` |
| `entities` | Canonical real-world things: names (canonical / EN / FR), type, coordinates, description, `verification_status` | unique `external_id` (`wikidata:Q…`, `gtfs:…`) — merges happen only on shared ids |
| `entity_aliases` | Alternative names with language and type (label, alias, abbreviation, historical, surname) | unique `(entity_id, normalized_alias)`; trigram index for lookup |
| `entity_relationships` | Sourced facts: subject — predicate — object entity or literal value, optional validity dates | exactly one of object / value; unique per (subject, predicate, object/value) |
| `entity_links` (migration `20261130000002`) | Cross-source "same thing" links: method (shared_id / name_coords / name_unique / name_nearby / person_name / manual), status (auto / candidate / confirmed / rejected), distance, evidence, reviewer. `entities.canonical_id` points each linked entity at its group's representative | `entity_a < entity_b`, unique pair; human decisions never overridden |
| `answer_submissions` | Unknown-answer queue: one row per (question, normalized input) with a count, `validation_status` and `review_status` | unique `(question_id, normalized_answer)` |
| `answer_reviews` | Each decision on a queued input by an admin, the entity matcher or an AI pre-screen, with confidence, reasoning and evidence | decision from a fixed list |
| `ingestion_jobs`, `generation_jobs` | Job runs: status, timings, stats, errors | status from a fixed list |
| `ai_usage` | LLM calls: purpose, provider, model, tokens, cost | non-negative counters |
| view `player_answer_statistics` | Per-answer submissions, distinct players and discovery rate | — |
| `answer_submission_players` (migration `20261130000003`) | Which players typed each queued input; `answer_submissions.player_count` caches the count, `ai_reviewed_for` the content hash the AI last pre-screened against | pk `(answer_submission_id, player_id)` |
| `worker_state` (`000003`) | Cursors of the unknown-answer worker (last `submissions.id` harvested) | pk `name` |

## Admin console (migration `20261130000004`)

| Table | Purpose | Key constraints |
|---|---|---|
| `question_edits` | Admin edits of a question's text fields, pinned to the content hash of the file version they apply to; re-applied by `db:seed`, ignored once the file changes | — (the newest edit for the current hash applies) |
| `answer_merges` | "Answer A is the same as answer B": A's forms become aliases of B; re-applied by `db:seed` | unique `(question_id, from_slug)`; `from_slug` ≠ `into_slug` |
| `ai_settings` | One row of console overrides for the AI environment defaults (enabled, model, effort, budget, caps) | single row (`id = true`) |

`answer_aliases.source` now also takes `review`, `entity` (000003) and `merge` (000004).

## Gameplay and players

| Table | Purpose |
|---|---|
| `players` | Anonymous player ids (cookie), display names |
| `sessions` | A Daily or Unlimited ride: question ids, progress, server-side double-check state (`precheck`), totals. One Daily per player per day (unique index) |
| `submissions` | Every final answer: input, status, matched answer, match method, score, tier, rarity basis |
| `daily_challenges` | The frozen question ids and score snapshot of each day |
| `appeals` | Player appeals of rejected answers and their resolution |
| `party_rooms` | Multiplayer room state (jsonb) |
| `answer_stats`, `answer_players`, `question_stats`, `rarity_models` | Rarity inputs: correct counts and distinct players per answer; models (estimated / observed) |
| `account_players`, `account_profiles` | Account links and profiles (display name, avatar appearance) |
| `rate_limits` | Shared fixed-window rate-limit counters |

## Brief → schema name mapping

| Brief | Schema |
|---|---|
| `questions.question_text_en/fr` | `questions.prompt_en/fr` |
| `questions.status` | `questions.review_status` |
| `answers.canonical_answer` | `answers.label_en` (+ `label_fr`) |
| `answers.accepted`, `verification_status` | an answer row exists only once accepted; the question's review status and sources carry verification |
| `answers.rarity_score` | computed from `est_weight` and `answer_stats` (`src/lib/game/scoring.ts`) |
| `answers.source_id` | `question_sources` (+ `entities.source_record_id` through `answers.entity_id`) |
| `answer_aliases.normalized_alias` | `answer_aliases.normalized_key` |
| `entities.aliases` | `entity_aliases` table |
| `answer_submissions.user_id` | per-player rows are `submissions` (via `sessions.player_id`); `answer_submissions` keeps `first_player_id` |
| `player_answer_statistics` | view over `answer_stats` / `question_stats` |
