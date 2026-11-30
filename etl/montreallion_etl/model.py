"""Candidate question model — serializes to the same JSON schema as data/seed/questions.json."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field

from .normalize import normalize_answer, slugify


@dataclass
class Answer:
    en: str
    fr: str | None = None
    aliases: list[str] = field(default_factory=list)
    signal: float = 0.0  # raw familiarity signal (e.g. sitelinks); converted to `est` later
    refs: list[str] = field(default_factory=list)  # provenance ids, e.g. "wikidata:Q123", "gtfs:STATION_M146"
    est: int = 50
    id: str = ""
    # Map position from the answer's own source record (lon, lat) and what it came from. Not part of the
    # question JSON or its content hash; written to the server-only answer-geo file.
    geo: tuple[float, float] | None = None
    geo_basis: str | None = None

    def key(self) -> str:
        return normalize_answer(self.en)

    def all_forms(self) -> list[str]:
        return [self.en, *([self.fr] if self.fr else []), *self.aliases]


@dataclass
class Candidate:
    id: str
    template: str
    concept: str  # semantic key used to dedupe against seed/other templates
    category: str
    scope: str
    prompt: dict[str, str]
    eligibility: dict[str, str]
    sources: list[dict]
    answers: list[Answer]
    est_basis: str
    ambiguous: list[str] = field(default_factory=list)
    issues: list[str] = field(default_factory=list)  # validation errors (block publishing)
    warnings: list[str] = field(default_factory=list)
    review_status: str = "in_review"
    # Editorial difficulty of the knowledge asked for (easy / medium / hard), independent of answer rarity.
    # Templates may set it; otherwise difficulty.py assigns it by question family. Not part of the content hash.
    difficulty: str | None = None
    # "person" when every answer is a person, so the game accepts a unique surname. Not part of the content hash.
    answer_type: str | None = None
    # Generation engine (step 6) only; all absent for template questions, so their content hashes are unchanged.
    explanation: dict[str, str] | None = None  # EN/FR; part of the content hash when present (players see it)
    confidence: float | None = None  # 0–1, see generate.confidence()
    ai: dict | None = None  # {"model", "fields"} when an LLM drafted part of the text
    interest: float | None = None
    approved_by: str | None = None  # "policy:…" when an approval policy, not a person, approved it

    def content_hash(self) -> str:
        """Changes whenever the playable content changes, invalidating earlier review decisions."""
        payload = {
            "prompt": self.prompt,
            "eligibility": self.eligibility,
            "answers": sorted([a.id, a.en, a.fr, sorted(a.aliases)] for a in self.answers),  # type: ignore[type-var]
            "ambiguous": sorted(self.ambiguous),
        }
        if self.explanation:
            payload["explanation"] = self.explanation
        return hashlib.sha256(json.dumps(payload, sort_keys=True, ensure_ascii=False).encode()).hexdigest()[:16]

    def to_json(self) -> dict:
        return {
            "id": self.id,
            "category": self.category,
            "scope": self.scope,
            "prompt": self.prompt,
            "eligibility": self.eligibility,
            "verification": "source-checked",
            "reviewStatus": self.review_status,
            **({"difficulty": self.difficulty} if self.difficulty else {}),
            **({"answerType": self.answer_type} if self.answer_type else {}),
            "sources": self.sources,
            **({"ambiguous": sorted(self.ambiguous)} if self.ambiguous else {}),
            "estBasis": self.est_basis,
            **({"explanation": self.explanation} if self.explanation else {}),
            "generator": {
                "template": self.template,
                "concept": self.concept,
                "contentHash": self.content_hash(),
                **({"confidence": self.confidence} if self.confidence is not None else {}),
                **({"ai": self.ai} if self.ai else {}),
                **({"approvedBy": self.approved_by} if self.approved_by else {}),
            },
            "answers": [
                {
                    "id": a.id,
                    "en": a.en,
                    **({"fr": a.fr} if a.fr and a.fr != a.en else {}),
                    "aliases": a.aliases,
                    "est": a.est,
                    **({"refs": a.refs} if a.refs else {}),
                }
                for a in self.answers
            ],
        }


def make_id(template: str, *parts: str) -> str:
    return "gen-" + "-".join(slugify(p) for p in (template, *parts) if p)[:76].strip("-")
