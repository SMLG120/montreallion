"""Step 6 question-generation engine and LLM gateway, on a small synthetic entity graph (no network, no cache)."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from montreallion_etl import generate as gen
from montreallion_etl.llm import AnthropicProvider, Budget, BudgetExceeded, Completion, Gateway, LLMError, check_schema, cost_usd

CFG = {"engine": {"enabled": True, "per_spec_limit": 8, "min_interest": 0.0, "duplicate_jaccard": 0.8},
       "approval": {"mode": "manual"}, "ai": {"enabled": False}}
LABELS = {"wikidata:Q11774891": ("ice hockey player", "joueur de hockey sur glace"), "wikidata:Q188143": ("Montreal Canadiens", "Canadiens de Montréal")}


def rec(src, ext, typ, en, fr=None, rels=(), sitelinks=0, aliases=()):
    url = {"wikidata": f"https://www.wikidata.org/wiki/{ext.split(':')[1]}", "stm-gtfs": "https://www.stm.info/x.zip",
           "montreal-open-data": "https://donnees.montreal.ca/dataset/limites", "osm": "https://www.openstreetmap.org/node/1"}[src]
    return {"content_hash": ext, "record": {"source_id": src, "external_id": ext, "source_url": url, "retrieved_at": "2026-11-21",
                                            "metadata": {"sitelinks": sitelinks} if sitelinks else {}},
            "entity": {"external_id": ext, "canonical_name": en, "entity_type": typ, "name_en": en, "name_fr": fr, "lat": None, "lon": None,
                       "description": None, "aliases": [{"alias": a, "alias_type": "alias", "language": None} for a in aliases],
                       "relations": [{"predicate": p, "object": o, "value": None} if ":" in o else {"predicate": p, "object": None, "value": o} for p, o in rels]}}


def write_graph(d: Path, extra: list[dict] = (), links: list[dict] = ()) -> None:
    gtfs = [rec("stm-gtfs", "gtfs:stm:route:1", "transit_line", "Green Line", "Ligne verte")]
    for i, name in enumerate(["Atwater", "Guy-Concordia", "Peel", "McGill"]):
        gtfs.append(rec("stm-gtfs", f"gtfs:stm:S{i}", "metro_station", name, name, [("served_by", "gtfs:stm:route:1"), ("located_in", "mtl-area:ville-marie")]))
    gtfs.append(rec("stm-gtfs", "gtfs:stm:S9", "metro_station", "Charlevoix", "Charlevoix", [("served_by", "gtfs:stm:route:1"), ("located_in", "mtl-area:le-sud-ouest")]))
    city = [rec("montreal-open-data", "mtl-area:ville-marie", "borough", "Ville-Marie", "Ville-Marie"),
            rec("montreal-open-data", "mtl-area:le-sud-ouest", "borough", "Le Sud-Ouest", "Le Sud-Ouest")]
    wd = [rec("wikidata", "wikidata:Q340", "place", "Montreal", "Montréal"),
          rec("wikidata", "wikidata:Q900", "metro_station", "Peel", "Peel", sitelinks=12)]  # linked to gtfs:stm:S2
    for i in range(6):
        wd.append(rec("wikidata", f"wikidata:Q{100 + i}", "person", f"Player {chr(65 + i)}", None,
                      [("wd:p19", "wikidata:Q340"), ("wd:p106", "wikidata:Q11774891"), ("wd:p54", "wikidata:Q188143")], sitelinks=5 + i))
    wd.append(rec("wikidata", "wikidata:Q199", "person", "Born Elsewhere", None, [("wd:p106", "wikidata:Q11774891"), ("wd:p54", "wikidata:Q188143")]))
    for name, rows in (("stm-gtfs", gtfs), ("montreal-open-data", city), ("wikidata", [*wd, *extra])):
        (d / f"{name}.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows), "utf-8")
    links = [{"a": "gtfs:stm:S2", "b": "wikidata:Q900", "status": "auto", "method": "name_coords"}, *links]
    (d / "links.jsonl").write_text("".join(json.dumps(l) + "\n" for l in links), "utf-8")


class FakeProvider:
    name, model = "fake", "claude-opus-5-5"

    def __init__(self, data=None, error=None):
        self.data, self.error, self.calls = data, error, 0

    def complete_json(self, system, user, schema, max_tokens):
        self.calls += 1
        if self.error:
            raise LLMError(self.error)
        return Completion(self.data, 1000, 200, self.model, self.name)


GOOD_DRAFT = {"explanation_en": "Wikidata lists these Montréal-born players as members of the club.",
              "explanation_fr": "Wikidata recense ces joueurs nés à Montréal comme membres du club.",
              "prompt_suggestion_en": "", "prompt_suggestion_fr": "", "concerns": ["Check that every player is born in Montréal."]}


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        write_graph(self.dir)
        self.g = gen.load_graph(self.dir)
        self.drafts = self.dir / "drafts.json"

    def tearDown(self):
        self.tmp.cleanup()

    def run_engine(self, existing=(), gateway=None, cfg=CFG, g=None):
        return gen.run_engine(list(existing), lambda *a: None, cfg=cfg, graph=g or self.g, wd_labels=LABELS, gateway=gateway, drafts_file=self.drafts)


class Graph(Base):
    def test_linked_entities_are_one_answer_with_pooled_names_and_wikidata_as_representative(self):
        self.assertEqual(self.g.canon["gtfs:stm:S2"], "wikidata:Q900")
        self.assertEqual(self.g.members["wikidata:Q900"], ["wikidata:Q900", "gtfs:stm:S2"])
        self.assertIn(("served_by", "gtfs:stm:route:1"), self.g.facts_of("wikidata:Q900"))  # fact from the GTFS member

    def test_mining_uses_only_relationships_and_respects_fixed_objects(self):
        spec = next(s for s in gen.SPECS if s.key == "born-occupation-team")
        groups = gen.mine(self.g, spec)
        self.assertEqual([(g.objects, len(g.subjects)) for g in groups], [(("wikidata:Q11774891", "wikidata:Q188143"), 6)])  # Q199 not born in MTL
        line = next(s for s in gen.SPECS if s.key == "line-in-area")
        self.assertEqual([g.objects for g in gen.mine(self.g, line)], [("gtfs:stm:route:1", "mtl-area:ville-marie")])  # Sud-Ouest has 1 < 3


class Candidates(Base):
    def test_question_has_every_required_field_in_both_languages(self):
        cands, stats = self.run_engine()
        self.assertEqual(stats["kept"], 2)
        line = next(c for c in cands if c.template == "engine-line-in-area")
        self.assertEqual(line.prompt["en"], "Which Green Line station is in Ville-Marie?")
        self.assertEqual(line.prompt["fr"], "Quelle station de la ligne verte se trouve sur le territoire de Ville-Marie ?")
        self.assertEqual(sorted(a.en for a in line.answers), ["Atwater", "Guy-Concordia", "McGill", "Peel"])
        peel = next(a for a in line.answers if a.en == "Peel")
        self.assertEqual(peel.refs, ["wikidata:Q900", "gtfs:stm:S2"])  # evidence from both linked records
        j = line.to_json()
        for k in ("id", "category", "difficulty", "scope", "sources", "explanation", "reviewStatus"):
            self.assertTrue(j.get(k), k)
        self.assertEqual(j["reviewStatus"], "in_review")
        self.assertTrue(0 < j["generator"]["confidence"] <= 0.99)
        self.assertTrue(all(s["license"].startswith(("CC BY 4.0", "CC0")) for s in j["sources"]))
        team = next(c for c in cands if c.template == "engine-born-occupation-team")
        self.assertEqual(team.prompt["en"], "Name a Montréal-born ice hockey player who played for the Montreal Canadiens.")
        self.assertEqual(team.answer_type, "person")

    def test_french_contractions(self):
        self.assertEqual(gen._fr("sur le territoire de Le Sud-Ouest ?"), "sur le territoire du Sud-Ouest ?")

    def test_object_without_a_label_is_skipped_not_guessed(self):
        _, stats = gen.run_engine([], lambda *a: None, cfg=CFG, graph=self.g, wd_labels={}, gateway=None, drafts_file=self.drafts)
        self.assertEqual(stats["specs"]["born-occupation-team"]["unlabelled"], 1)
        self.assertEqual(stats["specs"]["born-occupation-team"]["kept"], 0)

    def test_verification_catches_an_answer_without_the_fact(self):
        spec = next(s for s in gen.SPECS if s.key == "line-in-area")
        grp = gen.mine(self.g, spec)[0]
        c = gen.build_candidate(self.g, grp, [("Green Line", "Ligne verte"), ("Ville-Marie", "Ville-Marie")])
        self.assertEqual(gen.verify(self.g, grp, c), [])
        c.answers[0].refs = ["gtfs:stm:S9"]  # Charlevoix is in Le Sud-Ouest
        self.assertTrue(any("lacks" in x for x in gen.verify(self.g, grp, c)))

    def test_duplicate_of_an_existing_question_is_dropped(self):
        existing = [("gen-metro-in-ville-marie", {"atwater", "guyconcordia", "peel", "mcgill"})]
        cands, stats = self.run_engine(existing)
        self.assertNotIn("engine-line-in-area", [c.template for c in cands])
        self.assertEqual(stats["specs"]["line-in-area"]["duplicates"][0]["of"], "gen-metro-in-ville-marie")

    def test_running_twice_gives_identical_questions(self):
        a, _ = self.run_engine()
        b, _ = self.run_engine()
        self.assertEqual([(c.id, c.content_hash()) for c in a], [(c.id, c.content_hash()) for c in b])


class AI(Base):
    def gateway(self, provider, ledger="ledger.jsonl", **budget):
        return Gateway(provider, Budget(**budget) if budget else Budget(), self.dir / ledger)

    def test_draft_is_used_cached_and_never_changes_answers(self):
        plain, _ = self.run_engine()
        p = FakeProvider(GOOD_DRAFT)
        cands, stats = self.run_engine(gateway=self.gateway(p))
        self.assertEqual(p.calls, 2)
        team = next(c for c in cands if c.template == "engine-born-occupation-team")
        self.assertEqual(team.explanation["en"], GOOD_DRAFT["explanation_en"])
        self.assertEqual(team.ai, {"model": "claude-opus-5-5", "fields": ["explanation"]})
        self.assertIn("AI reviewer concern: Check that every player is born in Montréal.", team.warnings)
        self.assertEqual([[a.en for a in c.answers] for c in cands], [[a.en for a in c.answers] for c in plain])
        again = FakeProvider(GOOD_DRAFT)
        cands2, _ = self.run_engine(gateway=self.gateway(again))
        self.assertEqual(again.calls, 0)  # cached by content hash: no spend, same text
        self.assertEqual([c.content_hash() for c in cands2], [c.content_hash() for c in cands])
        self.assertEqual(len((self.dir / "ledger.jsonl").read_text().splitlines()), 2)

    def test_ungrounded_number_is_rejected_and_deterministic_text_kept(self):
        bad = {**GOOD_DRAFT, "explanation_en": "Wikidata lists 412 players born in Montréal who played for the club."}
        cands, _ = self.run_engine(gateway=self.gateway(FakeProvider(bad)))
        self.assertTrue(all(c.ai is None for c in cands))
        self.assertTrue(cands[0].explanation["en"].startswith("The STM schedule data"))

    def test_provider_failures_disable_ai_for_the_run(self):
        p = FakeProvider(error="authentication failed")
        cands, stats = self.run_engine(gateway=self.gateway(p))
        self.assertEqual(p.calls, 2)
        self.assertEqual(stats["kept"], 2)  # questions still generated, deterministically

    def test_budgets(self):
        gw = self.gateway(FakeProvider(GOOD_DRAFT), max_requests_per_run=1)
        schema = gen.AI_SCHEMA
        gw.ask("s", "u", schema)
        with self.assertRaises(BudgetExceeded):
            gw.ask("s", "u", schema)
        monthly = self.gateway(FakeProvider(GOOD_DRAFT), "month.jsonl", max_usd_per_month=0.001)
        monthly.ask("s", "u", schema)  # costs $0.008 at Opus 5.5 prices
        with self.assertRaises(BudgetExceeded):  # a new run in the same month reads the ledger
            self.gateway(FakeProvider(GOOD_DRAFT), "month.jsonl", max_usd_per_month=0.001).ask("s", "u", schema)

    def test_schema_violations_are_rejected(self):
        with self.assertRaises(LLMError):
            self.gateway(FakeProvider({"explanation_en": "x"})).ask("s", "u", gen.AI_SCHEMA)
        self.assertEqual(sorted(check_schema({"a": 1, "b": "x"}, {"type": "object", "properties": {"a": {"type": "integer", "maximum": 0}}, "additionalProperties": False})),
                         ["$.a: 1 out of range", "$.b: not allowed"])
        self.assertEqual(cost_usd("claude-opus-5-5", 1_000_000, 100_000), 6.0)


class Anthropic(unittest.TestCase):
    def client(self, text, stop="end_turn"):
        resp = SimpleNamespace(stop_reason=stop, model="claude-opus-5-5", usage=SimpleNamespace(input_tokens=10, output_tokens=5),
                               content=[SimpleNamespace(type="text", text=text)])
        sent = {}

        def create(**kw):
            sent.update(kw)
            return resp
        return SimpleNamespace(beta=SimpleNamespace(messages=SimpleNamespace(create=create))), sent

    def test_structured_output_request_and_parsing(self):
        client, sent = self.client('{"ok": true}')
        c = AnthropicProvider(client=client).complete_json("sys", "user", {"type": "object"}, 100)
        self.assertEqual((c.data, c.input_tokens, c.output_tokens), ({"ok": True}, 10, 5))
        self.assertEqual(sent["output_config"]["format"]["type"], "json_schema")
        self.assertEqual(sent["model"], "claude-opus-5-5")

    def test_refusal_and_truncation_are_errors(self):
        for stop in ("refusal", "max_tokens"):
            client, _ = self.client("{}", stop)
            with self.assertRaises(LLMError):
                AnthropicProvider(client=client).complete_json("s", "u", {}, 10)


class Policy(Base):
    def test_manual_never_approves_and_trusted_sources_only_approves_deterministic_official_data(self):
        cands, _ = self.run_engine()
        self.assertEqual(gen.apply_policy(cands, {}, {"mode": "manual"}), 0)
        n = gen.apply_policy(cands, {}, {"mode": "trusted-sources", "trusted_sources": ["stm-gtfs", "montreal-open-data"], "min_confidence": 0.5})
        # The métro question's answers include a Wikidata record (Peel), so it isn't approved either.
        self.assertEqual(n, 0)
        self.assertTrue(all(c.review_status == "in_review" for c in cands))
        n = gen.apply_policy(cands, {}, {"mode": "trusted-sources", "trusted_sources": ["stm-gtfs", "wikidata"], "min_confidence": 0.5})
        self.assertEqual(n, 2)
        self.assertEqual(cands[0].approved_by, "policy:trusted-sources")


if __name__ == "__main__":
    unittest.main()
