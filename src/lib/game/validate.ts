/**
 * Multi-stage answer validator (Montréallion 2.0, step 7).
 *
 *   1. exact       the input is a listed label or alias as written (after trimming and collapsing spaces)
 *   2. normalized  same key after accents, case, punctuation, apostrophes, hyphens, spacing, Saint/St, filler words
 *                  ("station", "parc"…) and, for people, a unique surname — `normalizeAnswer` / `matchAnswer`
 *   3. fuzzy       a bounded typo match: 0 edits under 5 characters, 1 under 9, 2 above; a tie between answers is ambiguous
 *   4. entity      the key is a known name of an ingested entity that is one of the question's answers (or linked to one),
 *                  and of no other entity group — see `src/lib/server/entity-match.ts`
 *   5. referee     (async, never on the request path) an AI pre-screen of what is still unknown — see `src/lib/server/referee.ts`
 *
 * Stages 1–4 are deterministic and may accept. Stage 5 never accepts: whatever it says, an unknown answer stays
 * pending until a person decides (owner decision 2026-11-30).
 */
import { matchAnswer } from "./match.ts";
import { normalizeAnswer } from "./normalize.ts";
import type { QuestionDef } from "./types";

export type DeterministicStage = "exact" | "normalized" | "fuzzy" | "entity";

export type Validation =
  | { outcome: "accepted"; stage: DeterministicStage; answerId: string }
  | { outcome: "ambiguous"; stage: Exclude<DeterministicStage, "exact"> }
  /** Not decided by any deterministic stage: stored for review, never accepted by an LLM. */
  | { outcome: "unknown" };

export type EntityLookup = (key: string) => Promise<{ kind: "match"; answerId: string } | { kind: "ambiguous" } | { kind: "none" }>;

export const MAX_INPUT = 120;

const collapse = (s: string) => s.normalize("NFC").trim().replace(/\s+/g, " ");

/** Stages 1–3: pure, synchronous, used on every submission. */
export function validateLocal(q: QuestionDef, raw: string): Validation {
  const input = collapse(raw.slice(0, MAX_INPUT));
  if (!input) return { outcome: "unknown" };
  const m = matchAnswer(q, input);
  if (m.kind === "ambiguous") return { outcome: "ambiguous", stage: "normalized" };
  if (m.kind === "none") return { outcome: "unknown" };
  if (m.by === "fuzzy") return { outcome: "accepted", stage: "fuzzy", answerId: m.answerId };
  const a = q.answers.find((x) => x.id === m.answerId)!;
  const written = [a.en, a.fr, ...a.aliases].filter((x): x is string => !!x).some((f) => collapse(f) === input);
  return { outcome: "accepted", stage: written ? "exact" : "normalized", answerId: m.answerId };
}

/** Stages 1–4. The entity lookup is optional (no database, or entities not loaded): then stage 4 is skipped. */
export async function validateAnswer(q: QuestionDef, raw: string, entityLookup?: EntityLookup): Promise<Validation> {
  const local = validateLocal(q, raw);
  if (local.outcome !== "unknown" || !entityLookup) return local;
  const key = normalizeAnswer(raw.slice(0, MAX_INPUT));
  if (key.length < 3) return local; // too short to identify an entity safely
  const e = await entityLookup(key);
  if (e.kind === "match" && q.answers.some((a) => a.id === e.answerId)) return { outcome: "accepted", stage: "entity", answerId: e.answerId };
  if (e.kind === "ambiguous") return { outcome: "ambiguous", stage: "entity" };
  return local;
}
