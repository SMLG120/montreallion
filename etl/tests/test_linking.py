"""Step 5 entity linking: every rule, the "never merge on names alone" guarantees, and canonical choice.

Synthetic entities only (no cache needed). ~0.0009° latitude ≈ 100 m.
"""

from __future__ import annotations

import unittest

from montreallion_etl.linking import Link, Node, canonical, clusters, guard_clusters, propose
from montreallion_etl.normalize import normalize_answer
from montreallion_etl.sources.wikidata import _key as strict_key

LAT, LON = 45.5, -73.6


def n(ext: str, source: str, name: str, fam: str | None, dlat: float | None = 0.0, aliases: tuple[str, ...] = (), same_as: tuple[str, ...] = ()) -> Node:
    names = [name, *aliases]
    lat = None if dlat is None else LAT + dlat
    lon = None if dlat is None else LON
    return Node(ext, source, name, fam, {normalize_answer(x) for x in names}, {strict_key(x) for x in names}, lat, lon, list(same_as))


def by_pair(links):
    return {tuple(sorted((l.a, l.b))): l for l in links}


class SharedIds(unittest.TestCase):
    def test_osm_wikidata_tag_with_agreeing_names_is_auto(self):
        links = by_pair(propose([n("osm:node/1", "osm", "Schwartz's", "poi", same_as=("wikidata:Q1",)), n("wikidata:Q1", "wikidata", "Schwartz's", "place", 0.00005)]))
        self.assertEqual(links[("osm:node/1", "wikidata:Q1")].status, "auto")
        self.assertEqual(links[("osm:node/1", "wikidata:Q1")].method, "shared_id")

    def test_tag_naming_the_building_not_the_business_needs_review(self):
        links = by_pair(propose([n("osm:node/1", "osm", "Marché des Éclusiers", "poi", same_as=("wikidata:Q1",)), n("wikidata:Q1", "wikidata", "Maison des Éclusiers", "place")]))
        self.assertEqual(links[("osm:node/1", "wikidata:Q1")].status, "candidate")

    def test_id_carried_by_several_places_is_a_brand_and_needs_review(self):
        links = propose([n("osm:node/1", "osm", "Boustan", "poi", same_as=("wikidata:Q1",)), n("osm:node/2", "osm", "Boustan", "poi", 0.01, same_as=("wikidata:Q1",)),
                         n("wikidata:Q1", "wikidata", "Boustan", "place")])
        self.assertTrue(links)
        self.assertTrue(all(l.status == "candidate" for l in links))


class Names(unittest.TestCase):
    def test_same_name_same_type_close_by_is_auto(self):
        links = by_pair(propose([n("gtfs:stm:S1", "stm-gtfs", "Jarry", "station"), n("wikidata:Q2", "wikidata", "Jarry station", "station", 0.0005)]))
        self.assertEqual(links[("gtfs:stm:S1", "wikidata:Q2")].status, "auto")

    def test_same_name_further_away_needs_review_and_far_away_is_never_linked(self):
        mid = propose([n("mtl-park:a:x", "montreal-open-data", "Parc Duval", "park"), n("wikidata:Q3", "wikidata", "Parc Duval", "place", 0.004)])
        self.assertEqual([l.status for l in mid], ["candidate"])
        far = propose([n("mtl-park:a:x", "montreal-open-data", "Parc Duval", "park"), n("wikidata:Q3", "wikidata", "Parc Duval", "place", 0.05)])
        self.assertEqual(far, [])

    def test_untyped_item_needs_the_full_name(self):
        # "Jarry Park" and the station "Jarry" share a loose key once "park" is dropped: never linked.
        self.assertEqual(propose([n("gtfs:stm:S1", "stm-gtfs", "Jarry", "station"), n("wikidata:Q4", "wikidata", "Jarry Park", "place", 0.0001)]), [])

    def test_incompatible_types_are_never_linked(self):
        self.assertEqual(propose([n("mtl-park:a:x", "montreal-open-data", "Parc Laurier", "park"), n("osm:node/9", "osm", "Parc Laurier", "poi")]), [])

    def test_restaurants_far_apart_with_one_name_are_different_places(self):
        self.assertEqual(propose([n("osm:node/1", "osm", "Chez Ma Tante", "poi"), n("osm:node/2", "osm", "Chez Ma Tante", "poi", 0.003)]), [])

    def test_people_are_only_ever_candidates(self):
        links = propose([n("mtl-artist:a", "montreal-open-data", "Sylvia Daoust", "person", None), n("wikidata:Q5", "wikidata", "Sylvia Daoust", "person", None)])
        self.assertEqual([(l.method, l.status) for l in links], [("person_name", "candidate")])

    def test_closed_network_unique_names_link_without_coordinates(self):
        links = propose([n("gtfs:stm:S1", "stm-gtfs", "Cartier", "station"), n("wikidata:Q6", "wikidata", "Cartier station", "station", None)])
        self.assertEqual([(l.method, l.status) for l in links], [("name_unique", "auto")])
        # If the name isn't unique in one source, it's only a candidate.
        links = propose([n("gtfs:stm:S1", "stm-gtfs", "Cartier", "station"), n("wikidata:Q6", "wikidata", "Cartier station", "station", None),
                         n("wikidata:Q7", "wikidata", "Cartier", "station", None)])
        self.assertTrue(links and all(l.status == "candidate" for l in links))


class Groups(unittest.TestCase):
    def test_only_the_nearest_same_named_item_per_source_is_linked(self):
        links = propose([n("mtl-park:a:loyola", "montreal-open-data", "Parc Loyola", "park"),
                         n("wikidata:Q8", "wikidata", "Parc Loyola", "place", 0.0006), n("wikidata:Q9", "wikidata", "Parc Loyola", "place", 0.0017)])
        self.assertEqual([(l.b, l.status) for l in links], [("wikidata:Q8", "auto")])

    def test_a_group_never_joins_two_entities_of_one_source(self):
        # OSM place tagged with Q10, but also named like a different Wikidata item next door.
        links = propose([n("osm:node/1", "osm", "Café Olimpico", "poi", same_as=("wikidata:Q10",)), n("wikidata:Q10", "wikidata", "Café Olimpico", "place"),
                         n("wikidata:Q11", "wikidata", "Café Olimpico", "place", 0.0003)])
        root = clusters(links)
        groups: dict[str, set[str]] = {}
        for x, r in root.items():
            groups.setdefault(r, set()).add(x)
        for g in groups.values():
            self.assertLessEqual(sum(1 for x in g if x.startswith("wikidata:")), 1, g)

    def test_cluster_guard_sends_a_two_same_source_group_to_review(self):
        nodes = {x.external_id: x for x in [n("osm:node/1", "osm", "A", "poi"), n("wikidata:Q1", "wikidata", "A", "place"), n("wikidata:Q2", "wikidata", "A", "place")]}
        links = guard_clusters([Link("osm:node/1", "wikidata:Q1", "shared_id", "auto"), Link("osm:node/1", "wikidata:Q2", "name_coords", "auto")], nodes)
        self.assertEqual({l.status for l in links}, {"candidate"})
        self.assertIn("one source", links[0].evidence["reason"])

    def test_canonical_prefers_wikidata_then_gtfs(self):
        nodes = {x.external_id: x for x in [n("osm:node/1", "osm", "A", "poi"), n("gtfs:stm:S1", "stm-gtfs", "A", "station"), n("wikidata:Q1", "wikidata", "A", "place")]}
        self.assertEqual(canonical(list(nodes), nodes), "wikidata:Q1")
        del nodes["wikidata:Q1"]
        self.assertEqual(canonical(list(nodes), nodes), "gtfs:stm:S1")


if __name__ == "__main__":
    unittest.main()
