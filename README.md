# Montréallion

[![CI](https://github.com/SMLG120/montreallion/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/SMLG120/montreallion/actions/workflows/ci.yml) [![Vercel](https://img.shields.io/website?url=https%3A%2F%2Fmontreallion.vercel.app%2Fapi%2Fhealth&label=vercel&logo=vercel&up_message=live&down_message=down)](https://montreallion.vercel.app)

A bilingual (EN/FR) Montréal rarity trivia game. Seven stops, 25 seconds each: name a valid answer, and the rarer it is, the more it scores (10–100).

## Quick start

Requires Node 24 (`.nvmrc`) with npm 11.19.1. The ETL needs Python 3.12+ and only the standard library.

```bash
npm install
npm run dev          # http://localhost:3000 — in-memory store, no database needed
```

## With a local database

```bash
createdb montreallion_dev
export DATABASE_URL=postgres://localhost:5432/montreallion_dev   # the db: scripts read the shell environment
npm run db:migrate && npm run db:seed
npm run dev                   # Next also reads .env.local (copy .env.example) for the app
```

Every variable is documented in `.env.example` and [`docs/deployment.md`](docs/deployment.md#environment-variables). All are server-only; never commit real values.

## Tests

```bash
npm run check                                   # typecheck, lint, unit tests, ETL tests
createdb montreallion_test
TEST_DATABASE_URL=postgres://localhost:5432/montreallion_test npm run test:db   # Postgres integration
npx playwright install chromium && npm run test:e2e                             # browser tests
```

## Data and content

```bash
npm run etl:ingest     # open data → etl/out/ingest (entities, aliases, relationships, cross-source links)
npm run etl:build      # template questions → data/generated (review decisions applied)
npm run db:ingest      # load entities into Postgres;   npm run db:seed   publish the bank
npm run ops:check      # read-only operations health check
```

## Documentation

| | |
|---|---|
| [`docs/PROJECT_STATE.md`](docs/PROJECT_STATE.md) | Current state, decisions, history |
| [`docs/architecture-audit.md`](docs/architecture-audit.md), [`docs/target-architecture.md`](docs/target-architecture.md) | Architecture: before and after |
| [`docs/database-schema.md`](docs/database-schema.md) | Tables and migrations |
| [`docs/data-sources.md`](docs/data-sources.md) | Sources, licences, ingestion |
| [`docs/ai-generation.md`](docs/ai-generation.md), [`docs/answer-validation.md`](docs/answer-validation.md) | Question generation; answer recognition |
| [`docs/question-selection.md`](docs/question-selection.md), [`docs/rarity-and-difficulty.md`](docs/rarity-and-difficulty.md) | How games are built and scored |
| [`docs/api.md`](docs/api.md), [`docs/admin-console.md`](docs/admin-console.md) | API routes; admin console |
| [`docs/deployment.md`](docs/deployment.md), [`docs/operations.md`](docs/operations.md) | Deploy, rollback, scheduled jobs, monitoring, AI budget |

Seed answers come from public sources (STM, City of Montréal, Wikipedia; CC BY-SA 4.0 for facts reused); see `data/seed/questions.json` for per-question provenance.
