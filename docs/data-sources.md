# Data sources and ingestion

Every fact in Montréallion comes from a cited, openly licensed source. The ETL (`etl/montreallion_etl`, Python standard library only) fetches each source through one cached HTTP layer and turns it into (a) question candidates and (b) entity and provenance records.

## Sources

| Source id | Source | Licence / attribution | What we use | Connector |
|---|---|---|---|---|
| `montreal-open-data` | [Données ouvertes de la Ville de Montréal](https://donnees.montreal.ca/) (CKAN API) | CC BY 4.0 — Ville de Montréal | borough and municipality limits, reference neighbourhoods, parks, cultural places, public art collection, streets (Géobase), electoral districts | `sources/ckan.py`, `sources/montreal.py` |
| `stm-gtfs` | STM GTFS and REM GTFS feeds | CC BY 4.0 — Société de transport de Montréal; REM feed under its open-data licence | métro and REM stations, lines, termini | `sources/gtfs.py` |
| `osm` | OpenStreetMap through the Overpass API | ODbL 1.0 — © OpenStreetMap contributors | named food and drink places, roads, interchanges | `sources/osm.py` |
| `wikidata` | Wikidata Query Service (SPARQL) | CC0 1.0 | entity ids (QIDs), EN/FR labels and variants, sitelink counts (familiarity), relationships (team membership, birthplace and occupation, burials, offices, twinnings…) | `sources/wikidata.py`, `templates/phaseh.py` |
| `wikipedia` | Wikipedia API (en, fr) | CC BY-SA 4.0 — only facts are reused, never article text in questions | lists (festivals, museums, restaurants…), article metadata: title, summary, categories, link count | `sources/wikipedia.py` |

Not used yet: DBpedia (Wikidata covers the same facts with stable ids) and BAnQ (no open machine-readable API found for the facts we need). Both can be added as connectors behind the same interfaces.

## Fetching rules

- **One HTTP layer** (`http.py`): every download is cached in `etl/.cache/raw/` with a manifest entry (URL, retrieval date, sha256, size), so builds re-run offline and every answer's source can be audited.
- **Throttling per host:** Wikidata ≈ 1 query per 62 s (WDQS limit), Wikipedia 3 s, Overpass 15 s; `Retry-After` honoured on 429/503.
- **Retries:** 4 attempts with back-off on network errors and 5xx.
- **Selective queries only:** fixed SPARQL / Overpass queries scoped to Montréal (bounding box or explicit relationships); no crawling.
- **Licence check:** CKAN resources are only used under an allowed licence (`ckan.ALLOWED_LICENCES`).
- **User agent:** a generic project client name, no personal contact details.

## Entity ingestion (step 4)

```
npm run etl:ingest [-- --source wikidata]     # → etl/out/ingest/<source>.jsonl + summary.json
npm run db:ingest  [-- wikidata]              # → Postgres (source_records, entities, entity_aliases, entity_relationships)
```

- Each line holds a **provenance record** (source, external id, URL, retrieval date, metadata) and, for real-world things, an **entity** with EN/FR names, type, coordinates, aliases and sourced relationships. Wikipedia lines are provenance only (articles are evidence, not entities).
- **External ids** are the source's own: `wikidata:Q340`, `osm:node/123`, `gtfs:stm:STATION_M146`, `mtl-art:<collection internal number>`. City datasets without ids get deterministic ids from area and name (`mtl-park:<area>:<name>`), stable across runs.
- **Relationships** point at another entity's external id (`served_by gtfs:stm:route:1`, `located_in mtl-area:ville-marie`, `wd:p54 wikidata:Q188143`) or hold a literal (`cuisine pizza`, `opened 1966`). The loader links them once the target entity exists and otherwise keeps the id as a literal; nothing is guessed.
- **Incremental and idempotent:** the content hash covers what the source says, not when it was fetched. `db:ingest` skips unchanged records, rewrites changed ones (aliases and relationships included), never resets a human verification, and records one `ingestion_jobs` row per source with counts or the error. Running it twice writes nothing the second time.
- **Failure isolation:** a source that fails (API down, malformed response) is reported in `summary.json` and the other sources still complete; a missing Wikipedia page is skipped individually.
- **No merging across sources here.** Entities from different sources stay separate until step 5 links them on shared external ids (e.g. an OSM `wikidata=` tag) or reviewed links — never on similar names alone.

Measured on the cached sources (2026-11-30): 20,127 records, 20,087 entities (Wikidata 11,228; OpenStreetMap 7,224; city open data 1,537; GTFS 98), 24,778 relationships; 40 Wikipedia article records. A full load into an empty database takes ≈ 4 s locally; a repeat load writes nothing.

## Entity linking (step 5)

`npm run etl:ingest` (all sources) ends with `linking.py`, which writes `etl/out/ingest/links.jsonl`; `npm run db:ingest` loads it into `entity_links` and sets `entities.canonical_id`. Entities are never physically merged: every source keeps its row and provenance, and a link records that two rows describe one thing.

| Rule | Status |
|---|---|
| OSM `wikidata=` tag naming an ingested item, claimed by exactly one OSM place, names agree | auto |
| same tag, but names differ (a business tagged with its building) or several places carry it (a brand) | candidate |
| identical normalized name, compatible type, both within 200 m | auto |
| identical name and type in a closed network (métro / REM stations, lines, boroughs), unique on both sides | auto |
| identical name, compatible type, 200 m – 1 km apart (or no coordinates) | candidate |
| people with the same name in two sources | candidate (namesakes) |
| different types, an untyped Wikidata item without the *full* name ("Jarry Park" vs the station "Jarry"), > 1 km apart, or a name shared by more than 40 entities | never linked |

Safeguards: each entity keeps only its best name match per other source; a group may never contain two entities of the same source (otherwise its links go to review); a person's decision (`confirmed` / `rejected`) is never overridden by a re-run, and rule-made links the rules stop proposing are removed. The representative of a group is its Wikidata row, then GTFS, city data, OSM. Wikidata items get their own coordinates (P625) from coordinate queries already in the cache — never a venue's coordinates.

Measured (2026-11-30): 292 automatic links (282 name + coordinates, 9 shared ids, 1 closed-network name), 50 for review (18 nearby names, 27 people, 5 shared ids), 292 linked groups of two; all 68 métro stations linked to Wikidata.
