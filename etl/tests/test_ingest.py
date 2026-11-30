"""Step 4 ingestion connectors: record validation, content hashing, per-source records, deterministic output.

All inputs are synthetic (the source loaders are patched), so these run without the download cache or network.
"""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from montreallion_etl import ingest
from montreallion_etl.ingest import Alias, Entity, Record, Relation, content_hash, summary, validate
from montreallion_etl.sources.gtfs import MetroData, Station


def rec(**kw) -> Record:
    e = Entity("wikidata:Q1", "Thing", "place", aliases=[Alias("Thing", "en", "label")])
    base = dict(source_id="wikidata", external_id="wikidata:Q1", source_url="https://www.wikidata.org/wiki/Q1", retrieved_at="2026-11-30", entity=e)
    base.update(kw)
    return Record(**base)


class Validation(unittest.TestCase):
    def test_valid_record(self):
        self.assertEqual(validate(rec()), [])

    def test_rejects_unloadable_records(self):
        self.assertTrue(validate(rec(source_id="myspace")))
        self.assertTrue(validate(rec(source_url="ftp://x")))
        self.assertTrue(validate(rec(entity=Entity("no prefix", "X", "place"))))
        self.assertTrue(validate(rec(entity=Entity("wikidata:Q1", "  ", "place"))))
        self.assertTrue(validate(rec(entity=Entity("wikidata:Q1", "X", "place", lat=91.0))))
        self.assertTrue(validate(rec(entity=Entity("wikidata:Q1", "X", "place", relations=[Relation("Has Space")]))))
        # A relation needs exactly one of object / value.
        self.assertTrue(validate(rec(entity=Entity("wikidata:Q1", "X", "place", relations=[Relation("p", object="wikidata:Q2", value="v")]))))
        self.assertEqual(validate(rec(entity=None)), [])  # provenance-only records (Wikipedia) are fine


class Hashing(unittest.TestCase):
    def test_hash_ignores_fetch_date_but_not_content(self):
        a = rec()
        self.assertEqual(content_hash(a), content_hash(rec(retrieved_at="2027-01-01")))
        self.assertNotEqual(content_hash(a), content_hash(rec(entity=Entity("wikidata:Q1", "Thing 2", "place"))))
        self.assertNotEqual(content_hash(a), content_hash(rec(metadata={"sitelinks": 3})))


class Gtfs(unittest.TestCase):
    def test_stations_lines_termini_and_area(self):
        stm = MetroData({"STATION_M1": Station("STATION_M1", "Berri-UQAM", 45.51, -73.56, {"1", "2"}, {"2"})}, "v1", ("", ""), "2026-11-21")
        rem = MetroData({}, "r1", ("", ""), "2026-11-21")
        index = mock.Mock(locate=lambda lon, lat: "Ville-Marie")
        with mock.patch.object(ingest.gtfs, "load_metro", return_value=stm), mock.patch.object(ingest.gtfs, "load_rem", return_value=rem):
            out = ingest.gtfs_records(index)
        ids = [r.external_id for r in out]
        self.assertEqual(ids, ["gtfs:stm:route:1", "gtfs:stm:route:2", "gtfs:stm:STATION_M1"])
        st = out[-1].entity
        rels = {(r.predicate, r.object) for r in st.relations}
        self.assertEqual(rels, {("served_by", "gtfs:stm:route:1"), ("served_by", "gtfs:stm:route:2"),
                                ("terminus_of", "gtfs:stm:route:2"), ("located_in", "mtl-area:ville-marie")})
        self.assertEqual(out[0].entity.name_fr, "Ligne verte")
        for r in out:
            self.assertEqual(validate(r), [])


class Osm(unittest.TestCase):
    def test_named_pois_with_cuisine_area_and_wikidata_link(self):
        pois = [
            {"id": "node/1", "lat": 45.5, "lon": -73.6, "tags": {"name": "Chez X", "amenity": "restaurant", "cuisine": "pizza;italian", "wikidata": "Q42"}},
            {"id": "node/2", "lat": 45.5, "lon": -73.6, "tags": {"amenity": "cafe"}},  # unnamed: skipped
            {"id": "way/3", "lat": 45.5, "lon": -73.6, "tags": {"name": "Y", "shop": "bakery", "wikidata": "not-a-qid"}},
        ]
        with mock.patch.object(ingest.osm, "food_pois", return_value=(pois, {"retrieved": "2026-11-21"})):
            out = ingest.osm_records(mock.Mock(locate=lambda lon, lat: "Le Plateau-Mont-Royal"))
        self.assertEqual([r.external_id for r in out], ["osm:node/1", "osm:way/3"])
        rels = {(r.predicate, r.object, r.value) for r in out[0].entity.relations}
        self.assertIn(("cuisine", None, "italian"), rels)
        self.assertIn(("cuisine", None, "pizza"), rels)
        self.assertIn(("same_as", "wikidata:Q42", None), rels)
        self.assertIn(("located_in", "mtl-area:le-plateau-mont-royal", None), rels)
        self.assertEqual(out[0].entity.entity_type, "amenity:restaurant")
        self.assertNotIn("same_as", {r.predicate for r in out[1].entity.relations})  # malformed QID ignored
        self.assertEqual(out[0].source_url, "https://www.openstreetmap.org/node/1")


def binding(qid: str, en: str | None, fr: str | None = None, sl: int = 5, alts: str = "") -> dict:
    b = {"p": {"value": f"http://www.wikidata.org/entity/{qid}"}, "item": {"value": f"http://www.wikidata.org/entity/{qid}"}, "sl": {"value": str(sl)}}
    if en:
        b["en"] = {"value": en}
    if fr:
        b["fr"] = {"value": fr}
    if alts:
        b["alts"] = {"value": alts}
    return b


class Wikidata(unittest.TestCase):
    def test_relations_from_queries_merged_per_item(self):
        from montreallion_etl.templates import phaseh

        specs = [
            phaseh.WD("a", "sports", "island", "easy", ("p", "p"), ("e", "e"), "?p wdt:P54 wd:Q188143 ; wdt:P31 wd:Q5 ."),
            phaseh.WD("b", "sports", "island", "easy", ("p", "p"), ("e", "e"), "?p wdt:P54 wd:Q188143 ; wdt:P166 wd:Q1136687 ; wdt:P31 wd:Q5 ."),
        ]
        results = {
            "wd-rel-a": [binding("Q1", "Ken Dryden", alts="Kenneth Wayne Dryden|KD"), binding("Q2", None, None), binding("Q3", "Q3")],
            "wd-rel-b": [binding("Q1", "Ken Dryden")],
            "wd-island-places": [binding("Q9", "Parc Jarry", "Parc Jarry")],
            "wd-metro-stations": [],
        }
        fake = lambda key, *a, **k: ({"results": {"bindings": results[key]}}, mock.Mock(retrieved="2026-11-25"))
        with mock.patch.object(phaseh, "WD_SPECS", specs), mock.patch.object(ingest, "fetch_json", side_effect=fake), \
                mock.patch.object(ingest, "cached_wikidata_coords", return_value={"Q9": (-73.62, 45.53)}):
            out = ingest.wikidata_records()
        self.assertEqual([r.external_id for r in out], ["wikidata:Q1", "wikidata:Q9"])  # unlabelled / QID-labelled items skipped
        ken = out[0]
        self.assertEqual(ken.entity.entity_type, "person")
        self.assertEqual(ken.metadata["queries"], ["a", "b"])
        self.assertEqual({(r.predicate, r.object) for r in ken.entity.relations}, {("wd:p54", "wikidata:Q188143"), ("wd:p166", "wikidata:Q1136687")})
        self.assertIn("Kenneth Wayne Dryden", [a.alias for a in ken.entity.aliases])
        self.assertNotIn("KD", [a.alias for a in ken.entity.aliases])  # unrelated short alt dropped
        self.assertEqual(out[1].entity.entity_type, "place")
        self.assertEqual((out[1].entity.lat, out[1].entity.lon), (45.53, -73.62))  # the item's own P625, from cache
        self.assertIsNone(ken.entity.lat)


class WikipediaSummary(unittest.TestCase):
    def test_first_prose_paragraph(self):
        text = "{{Infobox x}}\n\n'''Parc Jarry''' is a large urban park in the Villeray district of Montréal, Quebec, Canada, with sports fields.<ref>x</ref>\n\nMore."
        self.assertTrue(summary(text).startswith("Parc Jarry is a large urban park"))
        self.assertNotIn("<ref>", summary(text))
        self.assertEqual(summary("short"), "")


class Runner(unittest.TestCase):
    def test_output_is_sorted_deduplicated_and_a_failing_source_is_isolated(self):
        # Ids chosen so content-hash order differs from id order.
        r1, r2 = rec(external_id="wikidata:Q2", entity=Entity("wikidata:Q2", "B", "place")), rec()
        r0 = rec(external_id="wikidata:Q0", entity=Entity("wikidata:Q0", "A", "place"))
        bad = rec(external_id="wikidata:Q3", entity=Entity("bad id", "C", "place"))
        with tempfile.TemporaryDirectory() as d, mock.patch.object(ingest, "INGEST_DIR", Path(d)), \
                mock.patch.object(ingest, "wikidata_records", return_value=[r1, r2, r2, bad, r0]), \
                mock.patch.object(ingest, "wikipedia_records", side_effect=RuntimeError("API down")), \
                mock.patch.object(ingest, "cached_wikipedia_titles", return_value=[]):
            stats = ingest.run(["wikidata", "wikipedia"], log=lambda m: None)
            lines = (Path(d) / "wikidata.jsonl").read_text("utf-8").splitlines()
            again = ingest.run(["wikidata"], log=lambda m: None)
            self.assertEqual(lines, (Path(d) / "wikidata.jsonl").read_text("utf-8").splitlines())  # deterministic
            saved = json.loads((Path(d) / "summary.json").read_text("utf-8"))
        self.assertEqual(stats["wikidata"]["records"], 3)
        self.assertEqual(stats["wikidata"]["duplicates_skipped"], 1)
        self.assertEqual(stats["wikidata"]["invalid"], 1)
        self.assertEqual(stats["wikipedia"]["status"], "failed")
        self.assertEqual(again["wikidata"]["records"], 3)
        self.assertIn("wikipedia", saved)  # summary keeps sources not re-run
        ids = [json.loads(l)["record"]["external_id"] for l in lines]
        self.assertEqual(ids, ["wikidata:Q0", "wikidata:Q1", "wikidata:Q2"])

    def test_unknown_source_is_an_error(self):
        with self.assertRaises(ValueError):
            ingest.run(["myspace"])


if __name__ == "__main__":
    unittest.main()
