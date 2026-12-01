# Answer validation

Every submitted answer goes through the same staged validator (`src/lib/game/validate.ts`). Stages run in order and stop at the first one that decides.

| # | Stage | Where | Accepts? | What it does |
|---|---|---|---|---|
| 1 | Exact | `validateLocal` | yes | The input, trimmed and with spaces collapsed, is a listed label (EN/FR) or alias exactly as written. |
| 2 | Normalized | `normalizeAnswer`, `matchAnswer` | yes | Same comparison key after removing accents, case, punctuation, apostrophes, hyphens and extra spaces; Saint/Sainte/Mount → St/Ste/Mont; street abbreviations; filler words ("the", "le/la", "station", "parc", "bridge"…). For people questions, a surname (or initial + surname) is accepted only if exactly one answer has it. The key is shared with the ETL (parity fixtures in `data/normalize-fixtures.json`). |
| 3 | Fuzzy | `matchAnswer` | yes | Bounded typo match (Damerau–Levenshtein). 0 edits for keys under 5 characters, 1 under 9, 2 above. A key is never fuzzy-matched onto a shorter key's budget. If two answers are equally close, the input is ambiguous. No percentage similarity or prefix matching. |
| 4 | Entity | `src/lib/server/entity-match.ts` | yes | The normalized input is a known name (label, alias, historical name) of an ingested entity. Accepted only if every entity group with that name belongs to the same single answer: the entities in that answer's `refs`, plus everything linked to them. If the name also belongs to another answer, the result is ambiguous. If it also belongs to something that isn't an answer, the stage doesn't decide. |
| 5 | AI referee | `src/lib/server/referee.ts` | **no** | Runs asynchronously on inputs stages 1–4 left undecided (step 8 queue). Gives an advisory structured opinion. The answer stays pending until a person decides. |

Outcomes:
- `accepted` (with the stage and answer id);
- `ambiguous` (the player must be more specific);
- `unknown`: stored for review, never accepted automatically.

Rejection in the moment is safe: if a reviewer later accepts the input, it becomes an alias or a new answer for future players, and the player can appeal.

## AI referee

The referee is used only when the deterministic stages can't decide, and never on the request path. The game stays fast and keeps working when the provider is down.

**Input.** The referee receives:
- the question (EN/FR prompt, eligibility with any date or geographic limits, scope, category, source URLs);
- the submitted answer, quoted as JSON data;
- the accepted-answer count and the 30 accepted answers closest to the input;
- evidence: up to 5 ingested entities whose names resemble the input (pg_trgm), with their sourced facts and record URLs.

**Output.** Structured JSON (`output_config.format` with a JSON schema, re-checked with zod), with these fields:

| Field | Meaning |
|---|---|
| `verdict` | One of `valid`, `valid_missing`, `duplicate`, `incorrect`, `ambiguous`, `outdated` (see below) |
| `accepted` | The model's opinion only |
| `canonical_answer` | The usual name of what the input refers to |
| `matched_answer_id` | The accepted answer it names, if any |
| `confidence` | 0–1 |
| `reasoning` | Short explanation for the reviewer |
| `supporting_sources` | Evidence ids or URLs |
| `review_required` | The model's own flag; review is always required |

| Verdict | Meaning | Matching review action (step 8) |
|---|---|---|
| `valid` | Another correct form of an accepted answer | Add as alias |
| `duplicate` | A misspelling or variant of an accepted answer, not worth storing | None |
| `valid_missing` | Correct, but not in the list | Add as a new answer, with a source |
| `incorrect` | Does not satisfy the question | Reject |
| `ambiguous` | Could mean several things, only some valid | Reject, or add to the ambiguous list |
| `outdated` | Was valid, no longer is | Reject, with a note |

**Guardrails** (`applyGuardrails`; any failure turns the decision into `needs_review`):
- **Sources:** only ids or URLs we supplied are kept. Invented references are dropped and noted.
- **Answer ids:** `valid` and `duplicate` must name a real answer id.
- **Missing answers:** `valid_missing` must cite supplied evidence and must not already be an answer. Plausibility alone is never enough.
- **Consistency:** `accepted` must agree with the verdict.
- **Never accepts:** the system never accepts on the referee's word, whatever its confidence (owner decision 2026-11-30).

**Protections:**
- `screenInput` never sends links, emails, control characters, instruction-like text ("ignore previous instructions…"), letter-less or over-long input.
- The system prompt says all input is data. The player's text sits inside a JSON string.
- Output must match the schema.
- The model cannot write anything: it only returns an opinion.

**Budget and availability** (`src/lib/server/llm.ts`):
- **Configuration:** environment variables only (`.env.example`). Without `ANTHROPIC_API_KEY` the referee returns nothing and inputs stay pending.
- **Budgets:** a per-run request cap and a monthly spend cap. The cap is checked before every call against `ai_usage`, which records every call with tokens and cost.
- **Failures:** two failures in a row switch the referee off for the run. The SDK retries rate limits and overload errors with back-off.
- **Model:** Claude through the official SDK, with server-side refusal fallback.

## Tests

- `tests/fixtures/answer-validation.json`: the test dataset. It has correct, incorrect, alternative spelling, French, English, accented, punctuation, historical, ambiguous, duplicate, outdated and empty inputs, each with the stage that must decide it.
- `tests/unit/validator.test.ts`: the dataset, stage 4 rules, referee guardrails and response parsing, input screening, and provider request shape and errors.
- `tests/integration/postgres.test.ts`: entity matching against real tables (historical alias, a name shared with a non-answer, a name shared by two answers), pg_trgm evidence lookup, and the gateway's `ai_usage` ledger, caps and failure cut-off.

## Unknown-answer queue (step 8)

The game path does not change: every answer is already stored in `submissions`, and a rejected answer stays rejected in that game. A worker processes the rest offline (`src/lib/server/unknown-answers.ts`, `npm run unknown -- run`):

1. **Harvest.** Incorrect inputs since the last run become queue entries in `answer_submissions`, one per question and normalized input.
   - Each entry counts submissions and distinct players (`answer_submission_players`).
   - A watermark in `worker_state` means a re-run never counts a submission twice.
   - Spam-like inputs (links, emails, no letters, control characters) are never queued.
   - Each question's open queue is capped at 500.
   - An input that was already decided is only counted again, never re-queued.
2. **Deterministic check.** Stages 1–4 run again against the current answers:
   - it now matches (an alias was added since) → `duplicate`, closed;
   - it is ambiguous → `ambiguous`, closed;
   - it is an entity match → the input is added as an alias (source `entity`) and closed as `entity_match`. This is the only automatic acceptance.
3. **AI pre-screen.** An input still undecided after at least `AI_MIN_PLAYERS` distinct players (default 2) typed it goes to the referee once per question version (`ai_reviewed_for` = content hash).
   - The opinion is stored in `answer_reviews` as `ai:<model>`.
   - The entry stays open.
   - Without a key, or over budget, nothing is sent and entries simply wait.
4. **Human decision** (`decide`; admin screen in step 10):
   - `valid` adds the input as an alias of the chosen answer (source `review`), using the same checks as appeals (no ambiguous or taken keys);
   - `valid_missing` needs a canonical name and is exported with `npm run unknown -- export` to `etl/review/missing-answers.json`, so new answers go through the sourced content workflow rather than straight into production;
   - other decisions just close the entry.

Every decision (deterministic, entity, AI, human) is a row in `answer_reviews`. Aliases added by reviews, entity matches and appeals survive `db:seed`, unless the question file now lists the same key itself.

**Order of entries.** Most distinct players first, then most submissions.

**Effect on players.** An accepted alias works for future players. Past scores and frozen dailies are not changed.

## In the live game (step 11)

- **Where it runs.** The answer check (the "is this right?" step before confirming) runs stages 1–3 and, when they recognize nothing and the key has at least 3 characters, stage 4 against the entity tables.
- **Bounds.** Stage 4 is one indexed database query, limited to 400 ms (`ENTITY_TIMEOUT_MS`). On timeout or error the "not recognized" result stands, so the game never waits on it or fails because of it.
- **What a match does.** It upgrades only that same check (same question, same input) to a match. The player then confirms it as usual, and it scores like any other answer (`matchedBy: "exact"`).
- **Off switch.** It is off without a database, or with `ENTITY_MATCH=0`.
- **Not covered.**
  - An answer submitted without a check (for example, the timer ran out) uses stages 1–3.
  - Party mode uses stages 1–3.
  - Either way, the unknown-answer worker picks such inputs up later.
- **On Neon.** Until entities are loaded on Neon, stage 4 finds nothing and the game behaves exactly as before.
