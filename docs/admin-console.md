# Admin console

The console is at `/admin`. It is enabled only when `ADMIN_TOKEN` (24 or more random characters) is set on the server.

**Sign-in.** Sign in with the token and a reviewer name. The session is an HMAC-signed, httpOnly, SameSite=strict cookie that lasts 12 hours. Rotating the token ends every session.

**Authorization.** Every page and every server action checks the session on the server (`requireAdmin`), and actions validate their input with zod. Nothing from the console reaches the browser except rendered HTML.

## Pages

| Page | What it shows | What it changes |
|---|---|---|
| **Overview** `/admin` | Totals (questions, approved, awaiting review, accepted answers, entities, pending submissions), questions by status and category, data-source health, latest ingestion jobs, appeals, today's daily | — |
| **Questions** `/admin/questions` | Browse by status; search id, prompt and eligibility; filter by category and difficulty | — |
| **Question** `/admin/questions/[id]` | Prompt, eligibility, sources, editorial vs observed difficulty; each answer with its aliases, players, discovery rate, difficulty-adjusted share, and estimated vs live score with its basis; review and edit history | Approve, reject or send back to review; edit text, translations, explanation and difficulty; add an alias; merge duplicate answers |
| **Submissions** `/admin/submissions` | The unknown-answer queue (open / decided automatically / decided by a person): counts, closest answers, every decision and AI opinion with its sources and guardrail notes | Accept as alias, valid but missing, incorrect, duplicate, ambiguous, outdated |
| **Appeals**, **Names** | As before | As before |
| **Data** `/admin/data` | Each source's records, last retrieval, records older than 60 days, last job and its error; failed jobs; possible duplicate entities from the linker; all ingestion jobs | Queue a refresh (incremental or full) of a source; confirm or reject a proposed entity link |
| **AI** `/admin/ai` | Whether a key is configured (never the key), environment defaults vs settings in effect; usage this month and per month by purpose and model (requests, failures, tokens, cost); latest validation decisions (all / AI / people / automatic) | On/off, model (priced models only), effort, monthly budget, maximum requests per run, players before an AI pre-screen |

## How changes persist

Questions and answers come from versioned files, and `db:seed` rewrites them. Console changes are stored as decisions that the seed re-applies (`src/lib/server/content-overrides.ts`):

| Change | Stored in | Re-applied by the seed? |
|---|---|---|
| Review status | `question_reviews` | Yes, while the reviewed content is unchanged |
| Edit (text, translations, explanation, difficulty) | `question_edits`, pinned to the file version it was made on | Yes, while that file version is current. If the file changes, the file wins and the edit is shown as outdated; edits are never merged silently. The question keeps its review status. |
| Alias | `answer_aliases` (source `review`, `appeal` or `entity`) | Yes, unless the file now lists the same name |
| Merge | `answer_merges` | Yes. The duplicate's names become aliases of the kept answer (source `merge`). Its submissions, per-player records, queue entries and appeals move to the kept answer, distinct players are recounted, and the duplicate is removed. Past scores are not changed. |
| Valid but missing answer | `answer_reviews` | Exported with `npm run unknown -- export` for the sourced content workflow |

## Ingestion and AI from the console

- **Refresh requests.** A refresh is queued (`ingestion_jobs` with status `queued`) and is not run on the web server: ingestion is the Python ETL plus `db:ingest`, too long for a request. `npm run db:ingest -- --queued` loads only the requested sources and marks the requests fulfilled. The scheduled job (step 12) runs it.
- **AI settings.** Settings in `ai_settings` override the environment for the unknown-answer worker (`gatewayFor`). The key stays in the environment only: without it, AI is off whatever the settings say. Budgets are enforced before every call against `ai_usage`.

## Database protection

- **Migration.** Migration `20261130000004` adds `question_edits`, `answer_merges` and `ai_settings`, and widens the alias sources.
- **Row-level security.** All console and knowledge-engine tables have RLS enabled, with every privilege revoked from the `anon` and `authenticated` roles. With no policies, those roles can read or write nothing. The app connects with the owner role from server code only, and no table is exposed to the browser.
- **Missing roles.** Where these roles don't exist, the revokes are skipped. The protection then is that the database URL is server-only.
