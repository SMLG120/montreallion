# Deployment

**Live:** https://montreallion.vercel.app (Vercel project `smlg120s-projects/montreallion`). Every push to `main` deploys to production; other branches get preview deployments.

**Database:** Neon Postgres `montreallion-db` (free plan, iad1), provisioned through the Vercel Marketplace and connected to **Production only**. Accounts use Neon Auth on the same project (below).

## Components

| Part | Where | Deployed by |
|---|---|---|
| Next.js app (game, API, admin console) | Vercel | push to `main` (automatic) |
| Schema (`supabase/migrations/*.sql`) | Neon | `npm run db:migrate`, **manual** |
| Question bank (`data/seed`, `data/generated`) | Neon | `npm run db:seed`, **manual** |
| Knowledge engine (entities from open data) | Neon | `npm run etl:ingest` then `npm run db:ingest`, **manual** (or an admin's queued refresh, run by the daily workflow) |
| Scheduled jobs | GitHub Actions | the workflow files; see [`operations.md`](operations.md) |

Nothing automatic migrates or seeds production. The weekly data workflow opens a pull request; merging it deploys the bank *files*, and the database follows only when someone runs `db:seed`.

## Requirements

- **Node 24** (`.nvmrc`) with **npm 11.19.1** (`packageManager`; older npm writes lockfiles that `npm ci` rejects).
- **Python 3.12+** for the ETL (`etl/`). It uses only the standard library: no install step. The optional AI drafting step needs `pip install -r etl/requirements-ai.txt` (the Anthropic SDK). CI runs 3.12.
- **Postgres 15+** with `pg_trgm` (Neon has it). Any Postgres works; the app uses postgres.js, not a provider SDK.

## Environment variables

Server-only. None is ever `NEXT_PUBLIC_`, and none is committed (`.env*` is git-ignored; `.env.example` documents them without values).

| Variable | Where | Purpose |
|---|---|---|
| `DATABASE_URL` | Vercel (set by Neon), GitHub `production` environment | Postgres URL. Pooled on Vercel; use the *unpooled* URL for migrations, seeding and GitHub jobs. Falls back to `POSTGRES_URL`. Without it, local dev uses the in-memory store; on Vercel the app refuses to run. |
| `DATABASE_POOL_MAX` | Vercel | Pool size per instance; `1` on serverless. |
| `RATE_LIMIT_SALT` | Vercel (sensitive) | Hashes client IPs in rate-limit keys; raw IPs are never stored. |
| `ADMIN_TOKEN` | Vercel (sensitive) | Admin console sign-in; 24+ random characters. The console is disabled without it. |
| `NEON_AUTH_BASE_URL`, `NEON_AUTH_COOKIE_SECRET` | Vercel | Accounts (below). Both empty = accounts off. |
| `ANTHROPIC_API_KEY` | GitHub `production` environment, optional | AI pre-screen of unknown answers (daily job) and AI drafting (local ETL). Without it every AI step is skipped. |
| `AI_ENABLED`, `AI_MODEL`, `AI_EFFORT`, `AI_MAX_REQUESTS_PER_RUN`, `AI_MONTHLY_BUDGET_USD`, `AI_MIN_PLAYERS` | wherever the AI runs | Defaults; the admin console (`/admin/ai`) overrides them. See [`operations.md`](operations.md#ai-usage-and-budget). |
| `ENTITY_MATCH` | Vercel, optional | `0` switches off stage 4 of the live answer check. |
| `AUTH_DEV_BACKEND` | local / e2e only | In-memory sign-in backend. Ignored on Vercel, and `/api/health` flags it. |
| `TEST_DATABASE_URL` | local / CI | Disposable database for `npm run test:db`; its name must end in `_test`. |

Generate secrets with `openssl rand -base64 32`.

## First-time setup

1. **Database.** Create a Neon project (or any Postgres), then from this folder:
   ```sh
   DATABASE_URL='<unpooled url>' npm run db:migrate
   DATABASE_URL='<unpooled url>' npm run db:seed
   ```
   Every table has RLS enabled with no client grants, so a provider's auto-generated REST API exposes nothing. Only the server, which holds the connection string, reads or writes. *Supabase works the same way* (the folder is named `supabase/migrations` for historical reasons): use its session-pooler URL (port 5432) for migrations and its transaction pooler (6543) on Vercel. The app never uses supabase-js or an anon key.
2. **Vercel.** Import the repository (framework Next.js, default build). Set the function region next to the database (`iad1` for Neon us-east / Supabase ca-central-1). Add the variables above for Production. Previews have no database variables on purpose: they must not write production data, so game requests there fail.
3. **Verify** (required before calling it live):
   ```sh
   npm run smoke -- https://<deployment-url>
   ```
   `/api/health` must report `ok: true`, `store: "postgres"`, `db: "ok"`, at least 7 approved questions and no `problems`. If something is misconfigured it returns 503 and names the setting, never its value. The smoke test creates one throwaway party room and one empty Unlimited session; it never writes rarity stats or leaderboard rows.
4. **GitHub Actions** (scheduled jobs):
   - Settings → Environments → create `production`; add secret `DATABASE_URL` (Neon *unpooled* URL) and, if wanted, `ANTHROPIC_API_KEY`. Optionally add the variable `AI_MONTHLY_BUDGET_USD`. Optionally require a reviewer on the environment; the daily job will then wait for approval each day.
   - Settings → Actions → General → Workflow permissions: allow GitHub Actions to **create pull requests** (for the weekly data refresh).
   - Without the secret, the daily job and the production part of the monthly report skip themselves with a notice.

## Routine deploys

1. Open a branch, push, let CI pass (`ci.yml`: typecheck, lint, unit, ETL, database and Playwright tests against a Postgres service).
2. If the change adds a migration, apply it to Neon **before** merging code that needs it:
   ```sh
   npx vercel@latest env pull <private-file> --environment=production --yes
   set -a; . <private-file>; set +a
   DATABASE_URL="$DATABASE_URL_UNPOOLED" npm run db:migrate
   rm <private-file>
   ```
   Migrations are forward-only, additive and re-runnable, tracked in `app_migrations`; `tests/unit/phase-l.test.ts` rejects any that drops or truncates data. Code must tolerate a not-yet-applied migration (the admin console shows "migration needed"; the operations check reports pending migrations).
3. Merge to `main`. `post-deploy-smoke.yml` waits until production serves the commit (`/api/health` → `commit`) and smoke-tests it.
4. If the bank changed, seed with the same env-pull recipe: `DATABASE_URL="$DATABASE_URL_UNPOOLED" npm run db:seed`. Seeding over the network takes about 10 minutes (many small round trips). It is idempotent: questions are upserted per question, admin edits and answer merges are re-applied, and player data is never touched.
5. Entity data: `npm run etl:ingest` then `DATABASE_URL=… npm run db:ingest`. Idempotent: unchanged records (same content hash) are skipped.

**As of 2026-12-01**, Neon has not yet received migrations `20261130000002`–`000004`, the entity load or the matching re-seed (`db:seed` needs `000004`). Until then the admin console's newer pages show "migration needed", stage 4 of the answer check finds nothing, and the daily job skips its write steps.

## Rollback

| What | How |
|---|---|
| App code | Vercel → Deployments → a previous production deployment → **Instant Rollback** (or `npx vercel@latest rollback <deployment-url>`). Then `git revert` the bad commit on `main` so the next push doesn't redeploy it. Old code keeps working against a newer schema because migrations are additive. |
| A migration | No down-migrations. Write a new forward migration that undoes the change, review it, apply it manually. For data loss, use Neon's point-in-time restore (Neon Console → Restore) within your plan's history window. |
| Question content | Revert the bank file change in git and re-run `db:seed`; or reject the question in `/admin/questions` (immediate). |
| An accepted answer or alias | `/admin/questions/<id>`: remove the alias or merge, or reject the queue decision in `/admin/submissions`. |
| Stage 4 answer recognition | Set `ENTITY_MATCH=0` on Vercel and redeploy. |
| AI | `/admin/ai` → Enabled: off (immediate), or remove `ANTHROPIC_API_KEY`. |
| Scheduled jobs | Actions → the workflow → **Disable workflow**. |

## Accounts: Neon Auth (email code sign-in)

Accounts use Neon Auth (managed Better Auth) on the same Neon project. It's free up to 60,000 monthly active users. Players sign in with a 6-digit emailed code; sign-up and recovery use the same flow. Neon's shared email sender delivers codes, so no SMTP is needed to start.

1. Open the Neon Console. The database is Vercel-managed: Vercel → montreallion → Storage → the Neon database → **Open in Neon**.
2. On the **production branch** (the one in `DATABASE_URL`), open **Auth** and enable Neon Auth.
3. Enable **Email OTP** sign-in, with new-user registration allowed. Leave magic links off: the shared sender can't deliver them.
4. Under **Auth → Configuration → Domains**, add `https://montreallion.vercel.app`. Then turn off **Allow Localhost** for production.
5. Optional: under **Settings → Better Auth → Project Info**, set the application name shown in emails to `Montréallion`.
6. In Vercel → Settings → Environment Variables (Production), set `NEON_AUTH_BASE_URL` (the branch's Auth URL; `https://`) and `NEON_AUTH_COOKIE_SECRET` (32+ random characters; rotating it signs everyone out). Never set `AUTH_DEV_BACKEND` on Vercel.
7. Redeploy. `/api/health` should show `"problems":[]`, and `/account` should show the email form.
8. Migrations `20261123000002_accounts.sql` and `20261125000001_account_profiles.sql` (applied by `db:migrate`) create the account tables and the restricted, non-login `montreallion_account` role that RLS uses.

Neon's shared sender is rate-limited. If sign-in codes stop arriving under load, add custom SMTP under **Settings → Better Auth → Custom SMTP provider** (for example Resend: `smtp.resend.com`, port 465, user `resend`, password = API key).
