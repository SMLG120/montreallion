# Question generation and AI use

The generation engine (`etl/montreallion_etl/generate.py`, Montréallion 2.0 step 6) turns the ingested entity graph into new candidate questions. It runs inside `npm run etl:build`. `npm run etl:generate` gives a preview: it writes `etl/out/generate/report.md`, `summary.json` and `candidates.json` and changes nothing else.

## Pipeline

1. **Retrieve.** It reads entities and their sourced relationships from `etl/out/ingest/*.jsonl`; `etl:build` runs the ingest from cache first if needed. Linked entities (step 5, `auto` or `confirmed` links) count as one thing: their facts are pooled and they make one answer, citing every member as evidence.
2. **Find facts.** Each spec in `SPECS` names the relationships a question combines. The engine creates one group per combination of objects that actually occurs in the data, for example (Green Line, Ville-Marie).
3. **Build candidates.** Each group gets EN and FR prompts and eligibility text from fixed templates, answers (labels, every known name as an alias, per-answer `refs`), sources (dataset-level citations with licences), scope, explanation, difficulty and confidence.
4. **Score interest.** Score = 0.5 × answer-set size fit (8–80 is best) + 0.3 × familiarity + 0.2 × share of answers with a Wikipedia sitelink. Familiarity is the mean log of the answers' Wikipedia sitelink counts. Groups below `min_interest` are skipped, and at most `per_spec_limit` groups are kept per spec, best first.
5. **Check duplicates.** Candidates are compared with every existing template and seed question, and with each other, by answer-set Jaccard similarity. At ≥ `duplicate_jaccard` the candidate is dropped and the report names the question it duplicates.
6. **Validate.**
   - `verify()` re-checks every answer against the graph: its own records must carry every required fact, and it must be an entity of the right type.
   - Then the bank's own validation runs: EN/FR prompts, allow-listed licences, answer limits, alias collisions.
   - Any issue blocks the question.
7. **Submit for review.** New questions are written to the bank as `in_review`. Admins review them like any other question, pinned to the content hash.

| Spec | Format | Example | Source |
|---|---|---|---|
| `line-in-area` | Which metro station… | Which Green Line station is in Ville-Marie? | STM GTFS + City borough limits |
| `born-occupation-buried` | Name a historical… | Name a Montréal-born painter buried in Notre Dame des Neiges Cemetery. | Wikidata P19, P106, P119 |
| `born-occupation-team` | Name a Montreal… | Name a Montréal-born ice hockey player who played for the Montreal Canadiens. | Wikidata P19, P106, P54 |
| `public-art-in-area` | Which locations are found in… | Name a work from the City's public art collection located in Lachine. | City public art collection |
| `cultural-network-in-area` | Which borough… | Name a public library in Verdun. | City cultural places |

**Labels.** An object's name is taken from its ingested entity or from one cached Wikidata label query, which covers occupations and teams. A few category values have fixed wording (`LITERAL_LABELS`). A group whose object has no EN and FR label is skipped and counted under "No label"; it is never guessed.

**Difficulty.** Each spec has a base level. It goes one level up for fewer than 8 answers or barely-known answers, and one level down for 20+ well-known answers.

**Confidence (0–1).**
- It starts from the least-trusted source among the answers: STM 0.95, City 0.92, Wikidata 0.85, OSM 0.75.
- +0.03 when most answers are corroborated by two sources.
- −0.05 per blocking warning, up to −0.15.

## Approval workflow

The approval workflow is set in `etl/generate.config.json` → `approval.mode`:

- `manual` (default): a person approves or rejects every question (`npm run etl:review`, or the admin page).
- `trusted-sources`: a question is approved automatically only if all of these hold:
  - it has no AI-drafted text;
  - it has no blocking warnings;
  - its confidence is ≥ `min_confidence`;
  - every answer's evidence comes from `trusted_sources`.

  It is then marked `generator.approvedBy = "policy:trusted-sources"`. A human decision always wins over the policy.

## AI (optional)

The AI step only drafts. It never adds, removes or edits answers, sources or eligibility. It is never the reason a question is published.

- **Gateway** (`etl/montreallion_etl/llm.py`): provider-independent. `AnthropicProvider` calls Claude through the official SDK, using structured JSON output (`output_config.format`) and server-side refusal fallback. The SDK is optional: `pip install -r etl/requirements-ai.txt`. Without it, or without credentials, the step is skipped and the build stays deterministic.
- **What it does:** for each kept candidate it asks for:
  - an EN/FR explanation;
  - an optional phrasing suggestion per language;
  - concerns for the reviewer.

  The suggestions and concerns appear as reviewer warnings. The explanation replaces the deterministic one and is recorded in `generator.ai`.
- **Grounding checks:**
  - The input is treated as data, and the system prompt says to use only the given facts.
  - The output must match the schema.
  - It may not contain links, or any number that isn't in the input.
  - A draft that fails any check is discarded, and the deterministic text stays.
- **Idempotent and budgeted:**
  - Accepted drafts are cached in `etl/review/ai_drafts.json` (committed), keyed by the question's content hash, so a re-run makes no calls and produces identical text.
  - Every call, failed or not, is logged to `etl/out/generate/ai_usage.jsonl` with tokens and cost.
  - Caps: `max_requests_per_run`, `max_usd_per_run`, `max_usd_per_month` (the month is read from the ledger).
  - Two failures in a row disable AI for the rest of the run.
- **Configuration** (`ai` block): `enabled`, `provider`, `model` (default `claude-opus-5-5`), `effort`, `budget`.
- **Secrets:** `ANTHROPIC_API_KEY` comes from the environment (or an `ant auth login` profile). It is never in the repository or in frontend code.

## In production and automation

- The unknown-answer pre-screen (step 8) records every call in Postgres (`ai_usage`), and the admin AI page shows spend and decisions (step 10).
- ETL drafting keeps its local ledger (`etl/out/generate/ai_usage.jsonl`). It is a deliberate local step: the weekly workflow runs `etl:generate --no-ai`, so no scheduled job spends on drafting.
- Budgets, monitoring and the kill switches: [`operations.md`](operations.md#ai-usage-and-budget).
