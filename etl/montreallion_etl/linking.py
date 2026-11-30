"""Entity linking across sources (Montréallion 2.0, step 5).

Reads etl/out/ingest/<source>.jsonl and proposes links between entities that are the same real-world thing.
Entities are never physically merged: each keeps its own row and provenance; a link (and later a canonical id)
records that two rows describe one thing, with the evidence and a status.

Policy (deliberately conservative — two different places or people must never be merged because names look alike):

  auto       shared explicit id: an OSM `wikidata=` tag naming an ingested item, claimed by exactly one OSM place;
             identical normalized name + compatible type + both located within AUTO_M metres;
             identical normalized name + same type in a CLOSED network (métro / REM stations, lines, boroughs)
             where the name is unique on both sides.
  candidate  needs a human: people (namesakes are common), the same name REVIEW_M away or less without the auto
             conditions, a Wikidata id tagged on several OSM places (usually a brand), and any auto link inside a
             cluster that would hold two entities of the same source.
  (none)     different names, incompatible types, or further than REVIEW_M apart.

Output: etl/out/ingest/links.jsonl (sorted) + a "linking" entry in summary.json. Loaded by `npm run db:ingest`.
"""

from __future__ import annotations

import json
import math
from collections import defaultdict
from dataclasses import asdict, dataclass, field

from .ingest import INGEST_DIR, SOURCE_IDS
from .normalize import normalize_answer
from .sources.wikidata import _key as strict_key  # like normalize_answer but keeps "parc", "station"…

AUTO_M = 200.0
REVIEW_M = 1000.0
# Type families: entities are only compared within a family. "place" (untyped Wikidata items with coordinates) may
# match a located thing only through the coordinate rule, never through name uniqueness.
FAMILY = {
    "metro_station": "station", "rem_station": "station",
    "transit_line": "line",
    "borough": "area", "municipality": "area",
    "neighbourhood": "neighbourhood",
    "park": "park",
    "cultural_place": "venue", "public_artwork": "artwork",
    "person": "person",
}
CLOSED = {"station", "line", "area"}
PLACE_MATCHES = {"park", "venue", "artwork", "station", "area", "neighbourhood"}  # what an untyped place may be
SOURCE_RANK = {"wikidata": 0, "stm-gtfs": 1, "montreal-open-data": 2, "osm": 3}


@dataclass
class Node:
    external_id: str
    source: str
    name: str
    family: str | None
    keys: set[str]
    strict: set[str]
    lat: float | None
    lon: float | None
    same_as: list[str] = field(default_factory=list)


@dataclass
class Link:
    a: str
    b: str
    method: str  # shared_id | name_coords | name_unique | name_nearby | person_name
    status: str  # auto | candidate
    distance_m: float | None = None
    evidence: dict = field(default_factory=dict)


def family(entity_type: str, source: str) -> str | None:
    if entity_type in FAMILY:
        return FAMILY[entity_type]
    if entity_type.startswith(("amenity:", "shop:", "craft:")):
        return "poi"
    if source == "wikidata" and entity_type == "place":
        return "place"
    return None


def metres(a: Node, b: Node) -> float | None:
    if None in (a.lat, a.lon, b.lat, b.lon):
        return None
    la1, la2 = math.radians(a.lat), math.radians(b.lat)  # type: ignore[arg-type]
    dla, dlo = la2 - la1, math.radians(b.lon - a.lon)  # type: ignore[operator]
    h = math.sin(dla / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin(dlo / 2) ** 2
    return 2 * 6371000 * math.asin(math.sqrt(h))


def load_nodes() -> list[Node]:
    nodes = []
    for source in SOURCE_IDS:
        path = INGEST_DIR / f"{source}.jsonl"
        if not path.exists():
            continue
        for line in path.read_text("utf-8").splitlines():
            e = json.loads(line)["entity"]
            if not e:
                continue
            names = [e["canonical_name"]] + [a["alias"] for a in e["aliases"]]
            keys = {normalize_answer(x) for x in names} - {""}
            strict = {strict_key(x) for x in names} - {""}
            same = [r["object"] for r in e["relations"] if r["predicate"] == "same_as" and r["object"]]
            nodes.append(Node(e["external_id"], source, e["canonical_name"], family(e["entity_type"], source), keys, strict, e["lat"], e["lon"], same))
    return nodes


def _compatible(f1: str | None, f2: str | None) -> bool:
    if f1 is None or f2 is None:
        return False
    if f1 == f2:
        return True
    return (f1 == "place" and f2 in PLACE_MATCHES) or (f2 == "place" and f1 in PLACE_MATCHES)


def propose(nodes: list[Node]) -> list[Link]:
    by_id = {n.external_id: n for n in nodes}
    links: dict[tuple[str, str], Link] = {}

    def add(l: Link) -> None:
        a, b = sorted((l.a, l.b))
        l.a, l.b = a, b
        cur = links.get((a, b))
        # Keep the strongest evidence: auto beats candidate.
        if cur is None or (cur.status == "candidate" and l.status == "auto"):
            links[(a, b)] = l

    # 1. Shared explicit ids (OSM wikidata= tags).
    claims: dict[str, list[Node]] = defaultdict(list)
    for n in nodes:
        for q in n.same_as:
            if q in by_id and q != n.external_id:
                claims[q].append(n)
    for q, osm_nodes in claims.items():
        for n in osm_nodes:
            d = metres(n, by_id[q])
            if len(osm_nodes) == 1 and names_agree(n, by_id[q]):
                add(Link(n.external_id, q, "shared_id", "auto", d, {"tag": "wikidata", "qid": q}))
            elif len(osm_nodes) == 1:  # e.g. a restaurant tagged with the id of the building it occupies
                add(Link(n.external_id, q, "shared_id", "candidate", d, {"tag": "wikidata", "qid": q, "reason": "names differ"}))
            else:
                add(Link(n.external_id, q, "shared_id", "candidate", d, {"tag": "wikidata", "qid": q, "reason": f"{len(osm_nodes)} OSM places carry this id (brand?)"}))

    # 2. Same normalized name, compared only across sources and compatible types.
    by_key: dict[str, list[Node]] = defaultdict(list)
    for n in nodes:
        for k in n.keys:
            by_key[k].append(n)
    # Uniqueness of a name inside a family, per source (for closed networks).
    per_family_source: dict[tuple[str, str, str], int] = defaultdict(int)
    for n in nodes:
        for k in n.keys:
            per_family_source[(k, n.family or "", n.source)] += 1

    for key, group in by_key.items():
        if len(group) < 2 or len(group) > 40:  # very common names ("Sans titre", chains) give no identity signal
            continue
        for i, x in enumerate(group):
            for y in group[i + 1:]:
                if x.source == y.source or x.external_id == y.external_id or not _compatible(x.family, y.family):
                    continue
                if "place" in (x.family, y.family) and not (x.strict & y.strict):
                    continue  # an untyped item must carry the full name ("Parc Jarry" is not "Jarry" station)
                d = metres(x, y)
                ev = {"name": key}
                if x.family == "person" or y.family == "person":
                    add(Link(x.external_id, y.external_id, "person_name", "candidate", d, {**ev, "reason": "people: namesakes possible"}))
                    continue
                if d is not None and d <= AUTO_M:
                    add(Link(x.external_id, y.external_id, "name_coords", "auto", d, ev))
                elif x.family == y.family and x.family in CLOSED and d is None and \
                        per_family_source[(key, x.family, x.source)] == 1 and per_family_source[(key, y.family, y.source)] == 1:
                    add(Link(x.external_id, y.external_id, "name_unique", "auto", None, {**ev, "network": x.family}))
                elif d is not None and d <= REVIEW_M and x.family != "poi":
                    add(Link(x.external_id, y.external_id, "name_nearby", "candidate", d, ev))
                elif d is None and x.family == y.family and x.family != "poi":
                    add(Link(x.external_id, y.external_id, "name_nearby", "candidate", None, {**ev, "reason": "no coordinates"}))
    return guard_clusters(nearest_only(list(links.values()), by_id), by_id)


def names_agree(a: Node, b: Node) -> bool:
    if a.keys & b.keys:
        return True
    return any(k1 in k2 or k2 in k1 for k1 in a.keys for k2 in b.keys if min(len(k1), len(k2)) >= 4)


def nearest_only(links: list[Link], by_id: dict[str, Node]) -> list[Link]:
    """Name-based links: each entity keeps only its best match per other source (auto first, then nearest), so a
    second same-named item nearby doesn't drag two entities of one source into one cluster."""
    def rank(l: Link) -> tuple:
        return (l.status != "auto", l.distance_m if l.distance_m is not None else 1e9, l.a, l.b)

    keep: set[int] = set()
    best: dict[tuple[str, str], Link] = {}
    for l in links:
        if l.method == "shared_id":
            keep.add(id(l))
            continue
        for me, other in ((l.a, l.b), (l.b, l.a)):
            k = (me, by_id[other].source)
            if k not in best or rank(l) < rank(best[k]):
                best[k] = l
    chosen = {id(l) for l in best.values()}
    # A link survives only if it is the best for BOTH ends.
    out = []
    for l in links:
        if id(l) in keep:
            out.append(l)
        elif best.get((l.a, by_id[l.b].source)) is l and best.get((l.b, by_id[l.a].source)) is l:
            out.append(l)
    _ = chosen
    return out


def clusters(links: list[Link]) -> dict[str, str]:
    """Union-find over auto links: external id → cluster root."""
    parent: dict[str, str] = {}

    def find(x: str) -> str:
        parent.setdefault(x, x)
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for l in links:
        if l.status == "auto":
            parent[find(l.a)] = find(l.b)
    return {x: find(x) for x in parent}


def guard_clusters(links: list[Link], by_id: dict[str, Node]) -> list[Link]:
    """A cluster may hold at most one entity per source; otherwise its auto links all go to review."""
    for _ in range(3):
        root = clusters(links)
        members: dict[str, list[str]] = defaultdict(list)
        for x, r in root.items():
            members[r].append(x)
        bad = {r for r, xs in members.items() if len({by_id[x].source for x in xs}) < len(xs)}
        if not bad:
            break
        for l in links:
            if l.status == "auto" and root.get(l.a) in bad:
                l.status = "candidate"
                l.evidence = {**l.evidence, "reason": "cluster would join two entities of one source"}
    return links


def canonical(members: list[str], by_id: dict[str, Node]) -> str:
    return min(members, key=lambda x: (SOURCE_RANK.get(by_id[x].source, 9), x))


def run(log=print) -> dict:
    nodes = load_nodes()
    by_id = {n.external_id: n for n in nodes}
    links = sorted(propose(nodes), key=lambda l: (l.a, l.b))
    root = clusters(links)
    members: dict[str, list[str]] = defaultdict(list)
    for x, r in root.items():
        members[r].append(x)
    canon = {x: canonical(members[r], by_id) for x, r in root.items()}
    (INGEST_DIR / "links.jsonl").write_text("".join(json.dumps(asdict(l), ensure_ascii=False, sort_keys=True) + "\n" for l in links), "utf-8")
    stats = {
        "status": "ok",
        "entities": len(nodes),
        "links_auto": sum(l.status == "auto" for l in links),
        "links_candidate": sum(l.status == "candidate" for l in links),
        "by_method": {m: sum(l.method == m for l in links) for m in sorted({l.method for l in links})},
        "clusters": len(members),
        "entities_in_clusters": len(root),
        "canonical_by_source": {s: sum(1 for x, c in canon.items() if x == c and by_id[x].source == s) for s in SOURCE_RANK},
    }
    summary_file = INGEST_DIR / "summary.json"
    summary = json.loads(summary_file.read_text("utf-8")) if summary_file.exists() else {}
    summary["linking"] = stats
    summary_file.write_text(json.dumps(summary, indent=1, ensure_ascii=False, sort_keys=True) + "\n", "utf-8")
    log(f"linking: {stats['links_auto']} auto links, {stats['links_candidate']} for review, {stats['clusters']} clusters ({stats['by_method']})")
    return stats
