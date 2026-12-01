# Montréallion 2.0 — target architecture (proposal)

Status: **accepted 2026-11-30** with the decisions in §8. Builds on the current system described in `architecture-audit.md`; nothing here replaces the existing app.

## 1. Principles

- **Extend, don't rebuild.** Keep Next.js on Vercel, Neon Postgres, the game engine, accounts and the Python ETL.
- **Deterministic first, AI second.** The request path stays deterministic and fast; LLM work runs offline or asynchronously, is budgeted, and never alone makes an answer or question authoritative.
- **Evidence or review.** Every published answer has a source; anything unverified waits in a review queue.
- **Additive migrations, idempotent jobs.** Re-running any job must not duplicate data; no destructive migration runs automatically.
- **Free tier by default.** No new paid infrastructure; LLM spend is capped.

## 2. Architecture

```mermaid
flowchart LR
  subgraph Sources["External sources (cached, throttled)"]
    WD[Wikidata SPARQL]
    WP[Wikipedia API]
    MTL[Montréal open data / CKAN]
    OSM[OpenStreetMap / Overpass]
    GTFS[STM GTFS]
  end

  subgraph Engine["Data engine (Python, etl/) — GitHub Actions + local"]
    C[Connectors] --> N[Normalize]
    N --> D[Entity dedup + provenance]
    D --> G[Generators: templates + LLM drafts]
    G --> V[Validators: schema, sources, duplicates, answer checks]
    V --> R[Review package: bank JSON + reports]
  end

  subgraph LLM["LLM gateway (provider-independent)"]
    P[Provider adapter + JSON schema + budget/usage log]
  end

  subgraph App["Next.js on Vercel"]
    UI[Game UI, map, 3D climb, accounts]
    API[Route handlers: game, check, answer, appeals]
    M[Deterministic matcher]
    ADM[Admin console]
    W[Async worker: unknown-answer pre-screen]
  end

  DB[(Neon Postgres<br/>questions · answers · aliases · entities<br/>relationships · source_records · jobs<br/>submissions · reviews · stats)]

  Sources --> C
  G -. drafts .-> P
  W -. pre-screen .-> P
  R -->|PR + human approval| ADM
  R -->|db:seed on approval| DB
  UI --> API --> M
  API --> DB
  API -->|unknown answer| DB
  W --> DB
  ADM --> DB
```

## 3. Component responsibilities

| Component | Responsibility | Where |
|---|---|---|
| Connectors | One per source; paging, caching (`etl/cache`), retries, throttling, incremental sync by `content_hash` | `etl/montreallion_etl/sources/` (existing, extended) |
| Normalizer | Canonical / EN / FR names, aliases, accent and punctuation folding; byte-identical with the TS normalizer | `normalize.py` + `src/lib/game/normalize.ts` (existing) |
| Entity dedup | Merge only on shared external ids (Wikidata QID, GTFS stop id, city dataset id) or reviewed links — never on name similarity alone | new `etl/montreallion_etl/entities.py` |
| Generators | Template generators (existing 29) + LLM-drafted question/answer candidates grounded in entity relationships, with evidence | `templates/`, new `generate_llm.py` |
| Validators | Schema, bilingual text, ≥ 3 distinct answers, sources and licences, duplicate prompts / answer sets, alias collisions | `pipeline.py` (existing, extended) |
| Review | Content-hash-pinned approvals (decisions file + admin console) | existing |
| Matcher | Exact → normalized → surname → bounded fuzzy → entity alias; returns match / possible / ambiguous / none | `src/lib/game/match.ts` (existing, + entity stage) |
| Unknown-answer queue | Store every unknown submission once per (question, normalized input); dedupe; deterministic lookup against entities; optional async LLM pre-screen; human decision adds an alias or answer | new `answer_submissions` + admin page |
| LLM gateway | Provider adapter, structured JSON output validated with a schema, per-day budget and request caps, usage log; disabled cleanly when unset | new `src/lib/server/llm/` (TS) and `etl/montreallion_etl/llm.py` |
| Scheduler | GitHub Actions cron: weekly ingest + generate (opens a PR), daily unknown-answer pre-screen, monthly coverage report | `.github/workflows/` |

## 4. Data flow

1. **Ingest** (scheduled or manual): connectors fetch into the cache and `source_records` (url, external id, content hash, retrieved at). Unchanged hashes are skipped.
2. **Entities**: normalized and deduplicated into `entities` / `entity_aliases` / `entity_relationships`, each row linked to its source records.
3. **Generate**: templates and (optionally) LLM drafts produce candidate questions with answers, aliases, sources, scope, difficulty, explanation, confidence. LLM output is only accepted if every answer resolves to an ingested entity or carries a citation that the validator can check.
4. **Validate and review**: validators reject malformed candidates; the rest are `in_review`. A human approves in the console or decisions file; approvals are pinned to content hashes.
5. **Publish**: `db:seed` (per-question transactions, idempotent) on explicit approval; the app's 5-minute bank cache picks it up.
6. **Play**: the deterministic matcher answers in-request. An unknown input is recorded in `answer_submissions` (deduplicated) and scored incorrect as today.
7. **Learn**: a worker matches queued inputs against entities and, within budget, asks the LLM referee for a structured opinion with sources. Nothing is auto-accepted; the admin sees the evidence and accepts (alias / new answer) or rejects. Accepted answers apply to future players; past submissions can be re-scored through the existing appeal path.

## 5. Security boundaries

- Browser → only public route handlers; never answer lists before final submission; rate limits on every mutating route; anti-enumeration (3 checks per question).
- Server → Neon with the owner role; RLS enabled on every table with no client grants; account profiles through a restricted role with owner-only policies.
- Admin → server-side authorization on every admin route and server action (today a shared `ADMIN_TOKEN`; per-user admin roles tied to Neon Auth accounts are proposed).
- Secrets (`DATABASE_URL`, `ADMIN_TOKEN`, auth secrets, LLM key) only in Vercel / GitHub encrypted environment variables; never in client bundles or the repository.
- LLM inputs are treated as untrusted: player text is passed as quoted data in a fixed schema, outputs are schema-validated, and the model cannot trigger writes on its own.
- CI never writes to production; production seeding and migrations are manual, approved steps.

## 6. Deployment

- **Frontend + API:** Vercel (existing project), `main` → production, branches → previews.
- **Database:** Neon; additive migrations via `npm run db:migrate`, seeding via `npm run db:seed`, both run deliberately (documented in `docs/deployment.md`).
- **Data engine:** runs locally or in GitHub Actions; output is a pull request with regenerated bank files and reports, reviewed before merge.
- **Rollback:** Vercel instant rollback for code; migrations are additive so old code keeps working; bank changes revert through git and a reseed.

## 7. Conflicts with the brief that need a decision

1. **Supabase vs Neon.** The brief assumes Supabase (Postgres, Auth, Storage, Edge Functions). Production runs on Neon Postgres + Neon Auth with live player and account data. Recommendation: **stay on Neon** — it provides everything the brief needs from the database (Postgres, RLS, `pg_trgm`, full-text search); Next.js route handlers replace Edge Functions; no storage need exists yet. Migrating would risk user data for no functional gain.
2. **`/data-engine` vs `etl/`.** Recommendation: extend the existing Python ETL (it already has the Wikidata, Wikipedia, CKAN, OSM and GTFS connectors, caching, throttling and tests) instead of creating a parallel tree.
3. **Schema names.** The brief's columns (`question_text_en`, `canonical_answer`, …) map to existing ones (`prompt_en`, `label_en`, …). Recommendation: add the missing tables and columns, keep existing names, document the mapping.
4. **LLM provider, key and budget.** None exists. Needed for steps 6, 8 and AI explanations.
5. **Difficulty: 5 levels vs the 3 just shipped.** Recommendation: keep 3 stored levels; optionally expose 5 display bands derived from difficulty × rarity later.
6. **Automatic acceptance.** The brief allows AI verification; the current rule is that only reviewed answers count. Recommendation: AI only pre-screens; a human accepts (optionally: auto-accept when the input resolves to an ingested entity that satisfies the question's relationship, with no AI involved).
7. **Scheduled jobs and production.** Recommendation: scheduled jobs open pull requests and fill review queues; they never seed Neon automatically.

## 8. Decisions (2026-11-30, by the project owner)

| Question | Decision |
|---|---|
| Database platform | **Stay on Neon** (Postgres + Neon Auth). Add `pg_trgm`, full-text search and new tables there; Next.js route handlers instead of Edge Functions. |
| LLM provider | **Anthropic Claude first**, behind a provider-independent client. Key `ANTHROPIC_API_KEY` and a monthly budget in Vercel / GitHub secrets; every AI step degrades to the review queue without it. |
| Unknown answers counting without a human | **Entity match only**: auto-accept only when the input resolves to an ingested entity that satisfies the question's sourced relationship. AI opinions only pre-screen for the admin. |
| Difficulty | **Keep 3 stored levels** (easy / medium / hard) and the Daily 40/40/20 mix. |

Also adopted (recommendations 2, 3 and 7 in §7): extend `etl/` rather than a new `/data-engine` tree; keep existing column names and document the mapping; scheduled jobs open pull requests and fill review queues, never seed production.
