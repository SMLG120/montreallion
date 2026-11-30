"""Entity ingestion (Montréallion 2.0, step 4): one connector per external source.

Each connector turns already-supported sources into provenance records and, where the item is a real-world thing,
an entity with names, aliases and sourced relationships:

    {"record": {source_id, external_id, source_url, retrieved_at, metadata},
     "entity": {external_id, canonical_name, name_en, name_fr, entity_type, lat, lon, description,
                aliases: [{alias, language, alias_type}], relations: [{predicate, object | value}]} | null,
     "content_hash": "…"}

Output: etl/out/ingest/<source>.jsonl (sorted, deterministic) + summary.json. `npm run db:ingest` loads them into
source_records / entities / entity_aliases / entity_relationships idempotently.

Rules:
  * Downloads go through `http.fetch` (cache + manifest, per-host throttling, retries), with the SAME cache keys as the
    question templates, so a cached build ingests offline and nothing is fetched twice.
  * External ids are the source's own (wikidata:Q…, osm:node/…, gtfs:stm:…). City datasets without ids get
    deterministic ids from their names and area (mtl-park:<area>:<name>), stable across runs.
  * Connectors never merge entities across sources; that is step 5 (shared external ids or reviewed links only).
  * A relationship's object is another entity's external id; the loader resolves it when that entity exists and
    otherwise keeps the id as a literal value, so nothing is invented.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import asdict, dataclass, field
from typing import Callable

from . import OUT_DIR, geo
from .http import fetch_json
from .normalize import normalize_answer, slugify
from .sources import gtfs, montreal, osm, wikidata, wikipedia

INGEST_DIR = OUT_DIR / "ingest"
SOURCE_IDS = ("stm-gtfs", "montreal-open-data", "osm", "wikidata", "wikipedia")


@dataclass
class Alias:
    alias: str
    language: str | None = None
    alias_type: str = "alias"  # label | alias | abbreviation | historical | surname


@dataclass
class Relation:
    predicate: str
    object: str | None = None  # another entity's external id
    value: str | None = None  # or a literal


@dataclass
class Entity:
    external_id: str
    canonical_name: str
    entity_type: str
    name_en: str | None = None
    name_fr: str | None = None
    lat: float | None = None
    lon: float | None = None
    description: str | None = None
    aliases: list[Alias] = field(default_factory=list)
    relations: list[Relation] = field(default_factory=list)


@dataclass
class Record:
    source_id: str
    external_id: str
    source_url: str
    retrieved_at: str
    metadata: dict = field(default_factory=dict)
    entity: Entity | None = None


EXTERNAL_ID = re.compile(r"^[a-z0-9-]+:\S+$")
PREDICATE = re.compile(r"^[a-z0-9_:-]{2,60}$")


def validate(r: Record) -> list[str]:
    """Problems that would make the record unloadable (the DB enforces the same rules)."""
    errs = []
    if r.source_id not in SOURCE_IDS:
        errs.append(f"unknown source {r.source_id}")
    if not r.external_id or len(r.external_id) > 300:
        errs.append("bad record external_id")
    if not r.source_url.startswith("http"):
        errs.append("source_url must be http(s)")
    e = r.entity
    if e:
        if not EXTERNAL_ID.match(e.external_id):
            errs.append(f"bad entity external_id {e.external_id!r}")
        if not e.canonical_name.strip():
            errs.append("empty canonical_name")
        if not 2 <= len(e.entity_type) <= 60:
            errs.append("bad entity_type")
        if e.lat is not None and not (-90 <= e.lat <= 90) or e.lon is not None and not (-180 <= e.lon <= 180):
            errs.append("coordinates out of range")
        for rel in e.relations:
            if not PREDICATE.match(rel.predicate) or (rel.object is None) == (rel.value is None):
                errs.append(f"bad relation {rel}")
    return errs


def content_hash(r: Record) -> str:
    """Hash of what the source says (not when we fetched it): unchanged data keeps its hash across refreshes."""
    body = {"external_id": r.external_id, "metadata": r.metadata, "entity": asdict(r.entity) if r.entity else None}
    return hashlib.sha256(json.dumps(body, sort_keys=True, ensure_ascii=False).encode()).hexdigest()[:16]


def _labels(en: str | None, fr: str | None) -> list[Alias]:
    out = []
    if en:
        out.append(Alias(en, "en", "label"))
    if fr and fr != en:
        out.append(Alias(fr, "fr", "label"))
    return out


# ---------------------------------------------------------------- STM / REM GTFS
LINES = {"1": ("Green Line", "Ligne verte"), "2": ("Orange Line", "Ligne orange"), "4": ("Yellow Line", "Ligne jaune"), "5": ("Blue Line", "Ligne bleue")}


def gtfs_records(index: geo.AreaIndex | None, refresh: bool = False) -> list[Record]:
    out: list[Record] = []
    for feed, data, url in (("stm", gtfs.load_metro(refresh), gtfs.URL), ("rem", gtfs.load_rem(refresh), gtfs.REM_URL)):
        routes = sorted({line for s in data.stations.values() for line in s.lines})
        for rid in routes:
            en, fr = LINES.get(rid, (f"REM {rid}", f"REM {rid}")) if feed == "stm" else (f"REM line {rid}", f"Ligne REM {rid}")
            ext = f"gtfs:{feed}:route:{rid}"
            out.append(Record("stm-gtfs", ext, url, data.retrieved, {"feed": feed, "feed_version": data.feed_version, "route_id": rid},
                              Entity(ext, en, "transit_line", en, fr, aliases=_labels(en, fr))))
        for sid, s in sorted(data.stations.items()):
            ext = f"gtfs:{feed}:{sid}"
            rels = [Relation("served_by", object=f"gtfs:{feed}:route:{line}") for line in sorted(s.lines)]
            rels += [Relation("terminus_of", object=f"gtfs:{feed}:route:{line}") for line in sorted(s.termini_of)]
            area = index.locate(s.lon, s.lat) if index else None
            if area:
                rels.append(Relation("located_in", object=f"mtl-area:{slugify(area)}"))
            kind = "metro_station" if feed == "stm" else "rem_station"
            out.append(Record("stm-gtfs", ext, url, data.retrieved, {"feed": feed, "feed_version": data.feed_version, "stop_id": sid},
                              Entity(ext, s.name, kind, s.name, s.name, s.lat, s.lon, aliases=_labels(s.name, None), relations=rels)))
    return out


# ---------------------------------------------------------------- City of Montréal open data
def montreal_records(refresh: bool = False) -> tuple[list[Record], geo.AreaIndex]:
    out: list[Record] = []
    areas, info = montreal.areas(refresh)
    index = geo.AreaIndex([(a.name, a.geom) for a in areas])
    url = info.get("url", "https://donnees.montreal.ca/")
    day = info.get("retrieved", "")
    hoods, hood_info = montreal.neighbourhoods(refresh)
    # Official display names (en dashes, e.g. "Côte-des-Neiges–Notre-Dame-de-Grâce") come from the neighbourhood file;
    # the boundary file uses plain hyphens, kept as an alias. Same rule as pipeline.load_context; ids are unchanged.
    official = {normalize_answer(h["area"]): h["area"] for h in hoods}
    for a in sorted(areas, key=lambda a: a.name):
        ext = f"mtl-area:{slugify(a.name)}"
        name = official.get(normalize_answer(a.name), a.name)
        c = geo.centroid(a.geom)
        rels = [Relation("part_of", object="wikidata:Q340")] if a.kind == "borough" else []
        al = _labels(name, None) + ([Alias(a.name, None, "alias")] if name != a.name else [])
        out.append(Record("montreal-open-data", ext, url, day, {"dataset": "limites-administratives-agglomeration", "kind": a.kind},
                          Entity(ext, name, a.kind, name, name, c[1] if c else None, c[0] if c else None,
                                 aliases=al, relations=rels)))

    info = hood_info
    for h in sorted(hoods, key=lambda h: (h["area"], h["name"])):
        ext = f"mtl-hood:{slugify(h['area'])}:{slugify(h['name'])}"
        out.append(Record("montreal-open-data", ext, info.get("url", url), info.get("retrieved", day), {"dataset": "quartiers"},
                          Entity(ext, h["name"], "neighbourhood", h["name"], h["name"], aliases=_labels(h["name"], None),
                                 relations=[Relation("located_in", object=f"mtl-area:{slugify(h['area'])}")])))

    parks, info = montreal.parks(index, refresh)
    for p in sorted(parks, key=lambda p: (p["area"], p["type"], p["specific"])):
        name = f"{p['type']} {p['specific']}" if p["type"] != "Square" else f"Square {p['specific']}"
        ext = f"mtl-park:{slugify(p['area'])}:{slugify(name)}"
        al = _labels(None, name) + ([Alias(p["alt"], "fr", "alias")] if p.get("alt") else [])
        lon, lat = p["lonlat"] if p.get("lonlat") else (None, None)
        out.append(Record("montreal-open-data", ext, info.get("url", url), info.get("retrieved", day),
                          {"dataset": "grands-parcs-parcs-d-arrondissements-et-espaces-publics", "hectares": round(p["ha"], 3)},
                          Entity(ext, name, "park", None, name, lat, lon, aliases=al,
                                 relations=[Relation("located_in", object=f"mtl-area:{slugify(p['area'])}")])))

    places, info = montreal.cultural_places(refresh)
    for c in sorted(places, key=lambda c: (c["area"], c["name"])):
        ext = f"mtl-culture:{slugify(c['area'])}:{slugify(c['name'])}"
        rels = [Relation("located_in", object=f"mtl-area:{slugify(c['area'])}")] if c["area"] else []
        rels += [Relation("network", value=n) for n in sorted(set(c["networks"]))]
        out.append(Record("montreal-open-data", ext, info.get("url", url), info.get("retrieved", day), {"dataset": "lieux-culturels"},
                          Entity(ext, c["name"], "cultural_place", None, c["name"], aliases=_labels(None, c["name"]), relations=rels)))

    works, info = montreal.public_art(refresh)
    artists: dict[str, str] = {}
    for w in sorted(works, key=lambda w: (w["title"], w["area"])):
        if not w["title"]:
            continue
        # The collection's own internal number identifies a work (many are titled "Sans titre").
        ext = f"mtl-art:{w['id']}" if w.get("id") else f"mtl-art:{slugify(w['area'] or 'x')}:{slugify(w['title'])}"
        rels = [Relation("located_in", object=f"mtl-area:{slugify(w['area'])}")] if w["area"] else []
        for name in w["artists"]:
            aid = f"mtl-artist:{slugify(name)}"
            artists.setdefault(aid, name)
            rels.append(Relation("created_by", object=aid))
        lat, lon = w.get("lat"), w.get("lon")
        if lat is not None and lon is not None and not (45.3 <= lat <= 45.8 and -74.1 <= lon <= -73.4):
            lat = lon = None  # outside the island area: a data-entry slip, not a location
        meta = {"dataset": "art-public", **({"accession": w["accession"]} if w.get("accession") else {})}
        out.append(Record("montreal-open-data", ext, info.get("url", url), info.get("retrieved", day), meta,
                          Entity(ext, w["title"], "public_artwork", None, w["title"], lat, lon, aliases=_labels(None, w["title"]), relations=rels)))
    for aid, name in sorted(artists.items()):
        out.append(Record("montreal-open-data", aid, info.get("url", url), info.get("retrieved", day), {"dataset": "art-public", "role": "artist"},
                          Entity(aid, name, "person", name, name, aliases=_labels(name, None))))
    return out, index


# ---------------------------------------------------------------- OpenStreetMap
OSM_KIND = ("amenity", "shop", "craft")


def osm_records(index: geo.AreaIndex | None, refresh: bool = False) -> list[Record]:
    out: list[Record] = []
    pois, src = osm.food_pois(refresh)
    for p in sorted(pois, key=lambda p: p["id"]):
        t = p["tags"]
        name = (t.get("name") or "").strip()
        if not name:
            continue
        kind = next((f"{k}:{t[k]}" for k in OSM_KIND if t.get(k)), "poi")
        ext = f"osm:{p['id']}"
        en, fr = t.get("name:en"), t.get("name:fr")
        al = [Alias(name, None, "label")] + [a for a in _labels(en, fr) if a.alias != name]
        rels = [Relation("cuisine", value=c.strip()) for c in sorted(set((t.get("cuisine") or "").split(";"))) if c.strip()]
        if t.get("wikidata") and re.fullmatch(r"Q\d+", t["wikidata"]):
            rels.append(Relation("same_as", object=f"wikidata:{t['wikidata']}"))
        area = index.locate(p["lon"], p["lat"]) if index else None
        if area:
            rels.append(Relation("located_in", object=f"mtl-area:{slugify(area)}"))
        meta = {k: t[k] for k in ("opening_hours", "website", "brand", "addr:street", "disused", "check_date") if t.get(k)}
        out.append(Record("osm", ext, f"https://www.openstreetmap.org/{p['id']}", src["retrieved"], meta,
                          Entity(ext, name, kind, en or name, fr, p["lat"], p["lon"], aliases=al, relations=rels)))
    return out


# ---------------------------------------------------------------- Wikidata
TRIPLE = re.compile(r"wdt:(P\d+)\s+wd:(Q\d+)")
P31 = re.compile(r"wdt:P31\s+wd:(Q\d+)")


def wikidata_records(refresh: bool = False) -> list[Record]:
    from .templates.phaseh import WD_SPECS, _query, _variants

    by_id: dict[str, Record] = {}

    def add(qid: str, en: str | None, fr: str | None, alts: list[str], etype: str, meta: dict, rels: list[Relation], day: str) -> None:
        label = en or fr
        if not label or re.fullmatch(r"Q\d+", label):
            return
        ext = f"wikidata:{qid}"
        rec = by_id.get(ext)
        if rec is None:
            al = _labels(en, fr) + [Alias(a, None, "alias") for a in _variants(label, alts)]
            rec = by_id[ext] = Record("wikidata", ext, f"https://www.wikidata.org/wiki/{qid}", day, dict(meta), Entity(ext, label, etype, en, fr, aliases=al))
        else:  # the same item from several queries: union of relations, keep the most specific type
            if rec.entity.entity_type == "place" and etype != "place":
                rec.entity.entity_type = etype
            rec.metadata.setdefault("queries", [])
            rec.metadata["queries"] = sorted(set(rec.metadata["queries"]) | set(meta.get("queries", [])))
        have = {(r.predicate, r.object, r.value) for r in rec.entity.relations}
        for r in rels:
            if (r.predicate, r.object, r.value) not in have:
                rec.entity.relations.append(r)

    for spec in WD_SPECS:
        data, f = fetch_json(f"wd-rel-{spec.key}", wikidata.ENDPOINT, post={"query": _query(spec), "format": "json"}, refresh=refresh, timeout=180)
        rels = [Relation(f"wd:{p.lower()}", object=f"wikidata:{q}") for p, q in TRIPLE.findall(spec.body) if p != "P31"]
        cls = P31.findall(spec.body)
        etype = "person" if spec.human else (f"wd-class:{cls[0]}" if cls else "item")
        for b in data["results"]["bindings"]:  # type: ignore[index]
            qid = b["p"]["value"].rsplit("/", 1)[-1]
            alts = [x for x in (b.get("alts", {}).get("value") or "").split("|") if x]
            add(qid, b.get("en", {}).get("value"), b.get("fr", {}).get("value"), alts, etype,
                {"sitelinks": int(b["sl"]["value"]), "queries": [spec.key]}, rels, f.retrieved)

    for key, query, etype in (("wd-island-places", wikidata.PLACES_QUERY, "place"), ("wd-metro-stations", wikidata.STATIONS_QUERY, "metro_station")):
        data, f = fetch_json(key, wikidata.ENDPOINT, post={"query": query, "format": "json"}, refresh=refresh, timeout=180)
        for b in data["results"]["bindings"]:  # type: ignore[index]
            qid = b["item"]["value"].rsplit("/", 1)[-1]
            add(qid, b.get("en", {}).get("value"), b.get("fr", {}).get("value"), [], etype,
                {"sitelinks": int(b["sl"]["value"]), "queries": [key]}, [], f.retrieved)
    coords = cached_wikidata_coords()
    for ext, rec in by_id.items():
        c = coords.get(ext.split(":", 1)[1])
        if c and rec.entity:
            rec.entity.lon, rec.entity.lat = c
            rec.metadata["coords"] = "P625"
    return [by_id[k] for k in sorted(by_id)]


POINT = re.compile(r"^Point\(([-\d.]+) ([-\d.]+)\)$")


def cached_wikidata_coords() -> dict[str, tuple[float, float]]:
    """QID → (lon, lat) from the item's OWN coordinate (P625) in coordinate queries already cached by the question and
    map builds. A venue's coordinate (P276 → P625, `lc`) is never used as the item's location. No new requests."""
    from .http import _load_manifest

    out: dict[str, tuple[float, float]] = {}
    for key, entry in sorted(_load_manifest().items()):
        if not key.startswith(("wd-coords-", "wd-mappoints-")):
            continue
        try:
            data = json.loads(open(entry["path"], encoding="utf-8").read())
        except (OSError, ValueError):
            continue
        for b in data.get("results", {}).get("bindings", []):
            m = POINT.match((b.get("c") or {}).get("value", ""))
            if m:
                out.setdefault(b["item"]["value"].rsplit("/", 1)[-1], (float(m.group(1)), float(m.group(2))))
    return out


# ---------------------------------------------------------------- Wikipedia (provenance records, no entities)
CATEGORY = re.compile(r"\[\[(?:Category|Catégorie):([^\]|]+)", re.I)


def summary(wikitext: str, limit: int = 500) -> str:
    """First prose paragraph as plain text (no templates, refs, files or markup)."""
    for para in re.split(r"\n\s*\n", wikitext):
        text = wikipedia.plain(para).strip()
        if len(text) > 80 and not text.startswith(("|", "{", "=", "*", "#")):
            return text[:limit].rsplit(" ", 1)[0] + ("…" if len(text) > limit else "")
    return ""


def wikipedia_records(titles: list[tuple[str, str]], refresh: bool = False) -> list[Record]:
    out = []
    for lang, title in titles:
        try:
            text, src = wikipedia.page(title, lang, refresh)
        except (KeyError, TypeError):  # the API answered with an error (missing / renamed page): skip, don't guess
            print(f"  wikipedia: no page for {lang}:{title}, skipped")
            continue
        links = wikipedia.link_targets(text)
        meta = {
            "title": src["title"].split(": ", 1)[-1],
            "lang": lang,
            "summary": summary(text),
            "categories": sorted({c.strip() for c in CATEGORY.findall(text)})[:40],
            "links": len(links),
            "license": wikipedia.LICENSE,
        }
        out.append(Record("wikipedia", f"{lang}:{meta['title']}", src["url"], src["retrieved"], meta))
    return out


def cached_wikipedia_titles() -> list[tuple[str, str]]:
    """Article titles already fetched by the question templates (read from the cache manifest)."""
    from .http import _load_manifest

    out = []
    for key, entry in sorted(_load_manifest().items()):
        if not key.startswith("wp-"):
            continue
        m = re.search(r"https://(\w+)\.wikipedia\.org/.*[?&]page=([^&]+)", entry["url"])
        if m and "action=parse" in entry["url"]:
            from urllib.parse import unquote_plus

            out.append((m.group(1), unquote_plus(m.group(2))))
    return out


# ---------------------------------------------------------------- runner
def run(sources: list[str] | None = None, refresh: bool = False, log: Callable[[str], None] = print) -> dict:
    wanted = sources or list(SOURCE_IDS)
    unknown = set(wanted) - set(SOURCE_IDS)
    if unknown:
        raise ValueError(f"unknown sources: {sorted(unknown)}")
    INGEST_DIR.mkdir(parents=True, exist_ok=True)
    summary_file = INGEST_DIR / "summary.json"
    summary_out: dict = json.loads(summary_file.read_text("utf-8")) if summary_file.exists() else {}
    index: geo.AreaIndex | None = None
    mtl: list[Record] | None = None
    if {"montreal-open-data", "stm-gtfs", "osm"} & set(wanted):
        mtl, index = montreal_records(refresh)
    builders: dict[str, Callable[[], list[Record]]] = {
        "montreal-open-data": lambda: mtl or [],
        "stm-gtfs": lambda: gtfs_records(index, refresh),
        "osm": lambda: osm_records(index, refresh),
        "wikidata": lambda: wikidata_records(refresh),
        "wikipedia": lambda: wikipedia_records(cached_wikipedia_titles(), refresh),
    }
    for sid in wanted:
        try:
            records = builders[sid]()
        except Exception as e:  # one source failing must not stop the others
            log(f"{sid}: FAILED ({type(e).__name__}: {e})")
            summary_out[sid] = {"status": "failed", "error": f"{type(e).__name__}: {e}"[:500]}
            continue
        seen: set[str] = set()
        lines, problems, dupes, kept = [], [], 0, []
        for r in records:
            if r.external_id in seen:
                dupes += 1
                continue
            seen.add(r.external_id)
            errs = validate(r)
            if errs:
                problems.append({"external_id": r.external_id, "errors": errs})
                continue
            kept.append(r)
            lines.append((r.external_id, json.dumps({"record": {k: v for k, v in asdict(r).items() if k != "entity"},
                                                     "entity": asdict(r.entity) if r.entity else None,
                                                     "content_hash": content_hash(r)}, ensure_ascii=False, sort_keys=True)))
        lines = [line for _, line in sorted(lines)]  # by external id: stable, diff-friendly
        (INGEST_DIR / f"{sid}.jsonl").write_text("\n".join(lines) + ("\n" if lines else ""), "utf-8")
        ents = sum(1 for r in kept if r.entity)
        rels = sum(len(r.entity.relations) for r in kept if r.entity)
        summary_out[sid] = {"status": "ok", "records": len(lines), "entities": ents, "relations": rels,
                            "duplicates_skipped": dupes, "invalid": len(problems), "problems": problems[:20]}
        log(f"{sid}: {len(lines)} records, {ents} entities, {rels} relations, {dupes} duplicate ids skipped, {len(problems)} invalid")
    summary_file.write_text(json.dumps(summary_out, indent=1, ensure_ascii=False, sort_keys=True) + "\n", "utf-8")
    return summary_out
