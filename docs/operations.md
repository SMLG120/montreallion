# Operations

How Montréallion runs day to day: scheduled jobs, monitoring, what to do when something fails, AI spend, and data licensing. Deployment and rollback are in [`deployment.md`](deployment.md).

## Scheduled jobs (GitHub Actions)

| Workflow | When (UTC) | What it does | Writes to production? |
|---|---|---|---|
| `health-watch.yml` | every 6 h | `/api/health` must be ok, on Postgres, with no configuration problems | no |
| `daily-ops.yml` | daily 08:15 | 1. operations check (`npm run ops:check`); 2. unknown-answer worker (`npm run unknown -- run 200`: harvest wrong answers, entity match, AI pre-screen within budget); 3. source refreshes an admin queued in `/admin/data` (`etl:ingest --source …`, then `db:ingest -- --queued`) | steps 2–3 only, and only when the schema is current |
| `weekly-data.yml` | Mondays 09:40 | fetch all sources, rebuild entities and cross-source links (duplicate detection), rebuild template questions, generate candidates (no AI), coverage audit, run the tests; open a **pull request** if the bank changed (a date stamp alone doesn't count). Reports are kept 30 days as the `etl-out-<run>` artifact | no: a person reviews and merges; seeding stays manual |
| `monthly-report.yml` | 1st of the month 10:00 | coverage and category balance (`etl:audit`), observed vs editorial difficulty (`db:stats`), outdated answers and the operations check, posted as a GitHub issue "Content report YYYY-MM" | no (read-only) |
| `ci.yml`, `post-deploy-smoke.yml` | every push | tests; smoke test of production after each deploy | smoke test creates throwaway rows only |

The brief's suggested schedule maps onto these:

- **Daily:** refresh frequently changing data (admin-queued refreshes), check failed ingestion jobs (operations check), process pending answer submissions (worker).
- **Weekly:** discover new entities, generate candidate questions, run duplicate detection and data quality checks (`weekly-data.yml`).
- **Monthly:** review outdated answers, recalculate rarity and difficulty estimates (report only; estimates change through the bank), identify category imbalances, produce a content coverage report (`monthly-report.yml`).

Every job is idempotent: ingestion skips unchanged records by content hash, the worker keeps a cursor (`worker_state`) and one queue row per (question, normalized input), and queued refreshes are marked fulfilled. Running a job twice creates no duplicates. External APIs are throttled per host and cached per run by the ETL (`etl/montreallion_etl/http.py`), with a generic user agent.

GitHub disables scheduled workflows in public repositories after 60 days without repository activity; re-enable them under Actions if that happens. Pull requests opened by the weekly job use the workflow token, so CI doesn't start on them by itself: the job runs the tests before opening the PR, and pushing any commit to the branch (or closing and reopening the PR) runs full CI.

## Monitoring

- **`/api/health`**: `ok`, store, database reachability, approved-question count, today's date key, deployed commit, and configuration `problems` (names only, never values). Watched every 6 hours and after every deploy.
- **`npm run ops:check`** (read-only; `src/lib/server/ops-health.ts`). Errors fail the daily job, so GitHub emails the owner; warnings appear in the job summary.

  | Level | Finding |
  |---|---|
  | error | fewer than 7 approved questions; a source's latest ingestion failed; an admin refresh request waiting 2+ days; wrong answers older than 2 days never read by the worker |
  | warn | pending migrations; failed ingestion jobs in the last 7 days; a source not refreshed in 60 days; review queue entries older than 14 days; answers whose sources are all older than 60 days; AI spend at 80% of the monthly budget or mostly failing; a category with under half the average number of approved questions |
  | info | question counts, queue size, AI spend |

- **Admin console** (`/admin`): source health, job history, failed jobs, duplicate candidates, the unknown-answer queue, AI usage and decisions.

## Runbooks

| Symptom | Do this |
|---|---|
| Health watch fails | Open `/api/health`. `db: "error"` → check Neon status and the `DATABASE_URL` on Vercel. `problems` lists missing settings. A bad deploy → Instant Rollback ([`deployment.md`](deployment.md#rollback)). |
| "migration(s) not applied" | Apply them deliberately with the env-pull recipe in [`deployment.md`](deployment.md#routine-deploys). The daily job resumes its write steps on its next run. |
| A source's ingestion failed | `/admin/data` shows the error. Usually the upstream API was down or rate-limited: queue a refresh there and the daily job retries. If the source changed its format, fix the connector in `etl/montreallion_etl/sources/` with a test. |
| Worker not reading answers | Check the latest `daily operations` run; a missing `DATABASE_URL` secret or pending migrations skip the worker. Run it by hand: `DATABASE_URL=… npm run unknown -- run`. |
| Review queue growing | Decide entries in `/admin/submissions`; "valid but missing" answers are exported with `npm run unknown -- export` for the ETL. |
| Weekly PR opened | Read the report in the PR body and the artifact. Merge only if the changes are right; then seed Neon manually. Close it otherwise: nothing reaches players. |
| Category imbalance in the monthly report | Approve in-review questions in that category or add templates; the daily selection already balances categories within a game. |

## AI usage and budget

- **Provider:** Anthropic Claude through a provider-independent gateway (`src/lib/server/llm.ts`, `etl/montreallion_etl/llm.py`). The key is server or CI only; the game never calls the AI during play.
- **Uses:**
  - the unknown-answer pre-screen in the daily job (advisory: a person decides; only an entity match counts without a person);
  - optional EN/FR explanation drafts in the local ETL (never answers or sources). The weekly workflow runs generation with `--no-ai`.
- **Budget:**
  - Default $5/month (`AI_MONTHLY_BUDGET_USD`) and 50 requests per run (`AI_MAX_REQUESTS_PER_RUN`). Only inputs from at least `AI_MIN_PLAYERS` players (default 2) are sent.
  - `/admin/ai` overrides all of these and can switch AI off.
  - Every call, failed or not, is logged in `ai_usage` with tokens and cost. The gateway checks the month's spend before each call and stops at the budget.
  - The operations check warns at 80%.
- **Without a key:** every AI step is skipped, unknown answers stay pending for a person, and the game is unaffected.

## Data licensing

Sources, licences and attribution are listed in [`data-sources.md`](data-sources.md) and [`etl/README.md`](../etl/README.md#sources-all-licences-checked). In short:

- City of Montréal open data, STM/REM/exo GTFS: CC BY 4.0.
- Wikidata: CC0.
- Wikipedia: CC BY-SA 4.0, facts only, revision-pinned.
- OpenStreetMap: ODbL, matched-only use.

Every answer keeps its source references, and questions cite their sources with retrieval dates.

## Manual tasks

| Task | Command |
|---|---|
| Apply migrations to Neon | `DATABASE_URL="$DATABASE_URL_UNPOOLED" npm run db:migrate` (env-pull recipe) |
| Publish approved questions | `npm run etl:build && DATABASE_URL=… npm run db:seed` |
| Load entities | `npm run etl:ingest && DATABASE_URL=… npm run db:ingest` |
| Review generated questions | `/admin/questions`, or `npm run etl:review -- …`; keep console decisions in git with `npm run db:export-reviews` |
| One-off health check | `DATABASE_URL=… npm run ops:check` |
| Difficulty report | `DATABASE_URL=… npm run db:stats` |
