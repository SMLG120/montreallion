/**
 * Loads ETL ingestion output (etl/out/ingest/<source>.jsonl, from `npm run etl:ingest`) into the knowledge-engine
 * tables: source_records, entities, entity_aliases, entity_relationships, with one ingestion_jobs row per source.
 *
 *   node scripts/db.ts ingest [source ...]      (npm run db:ingest)
 *
 * Idempotent and incremental: a record whose content hash is unchanged is skipped; changed records rewrite their
 * entity, aliases and relationships. Work is committed in chunks with retries, so a dropped connection loses at most
 * one chunk and a rerun completes the rest. Entities are never merged here (step 5): one entity per external id.
 * A relationship whose object entity isn't loaded (yet) keeps the object's external id as a literal value; it is
 * resolved to the entity once that entity exists.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type postgres from "postgres";
import { normalizeAnswer } from "../src/lib/game/normalize.ts";

type Sql = ReturnType<typeof postgres>;
type Log = (m: string) => void;
type Retry = <T>(what: string, fn: () => Promise<T>, log: Log) => Promise<T>;

export const SOURCES = ["montreal-open-data", "stm-gtfs", "osm", "wikidata", "wikipedia"] as const;

type Line = {
  content_hash: string;
  record: { source_id: string; external_id: string; source_url: string; retrieved_at: string; metadata: Record<string, unknown> };
  entity: null | {
    external_id: string;
    canonical_name: string;
    name_en: string | null;
    name_fr: string | null;
    entity_type: string;
    lat: number | null;
    lon: number | null;
    description: string | null;
    aliases: { alias: string; language: string | null; alias_type: string }[];
    relations: { predicate: string; object: string | null; value: string | null }[];
  };
};

const CHUNK = 400;
const chunks = <T,>(xs: T[], n: number) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

export function readLines(file: string): Line[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Line);
}

export type IngestStats = { source: string; records: number; unchanged: number; written: number; entities: number; aliases: number; relations: number };

/** Loads one source's lines. Returns counts; records an ingestion_jobs row (succeeded / failed). */
export async function ingestSource(sql: Sql, source: string, lines: Line[], retry: Retry, log: Log, triggeredBy = "manual"): Promise<IngestStats> {
  const [job] = await sql<{ id: number }[]>`insert into ingestion_jobs (source_id, job_type, status, triggered_by, started_at)
                                            values (${source}, 'incremental', 'running', ${triggeredBy}, now()) returning id`;
  const stats: IngestStats = { source, records: lines.length, unchanged: 0, written: 0, entities: 0, aliases: 0, relations: 0 };
  try {
    const have = new Map((await sql<{ external_id: string; content_hash: string }[]>`
      select external_id, content_hash from source_records where source_id = ${source}`).map((r) => [r.external_id, r.content_hash]));
    const changed = lines.filter((l) => {
      if (l.record.source_id !== source) throw new Error(`line for ${l.record.source_id} in ${source} file`);
      return have.get(l.record.external_id) !== l.content_hash;
    });
    stats.unchanged = lines.length - changed.length;

    for (const [i, part] of chunks(changed, CHUNK).entries()) {
      await retry(`${source} chunk ${i + 1}`, () => sql.begin((tx) => writeChunk(tx as unknown as Sql, part, stats)), log);
    }
    stats.written = changed.length;
    await sql`update ingestion_jobs set status = 'succeeded', finished_at = now(), stats = ${sql.json(stats)} where id = ${job.id}`;
    // Refresh requests queued from the admin console for this source are fulfilled by this run.
    await sql`update ingestion_jobs set status = 'succeeded', started_at = coalesce(started_at, now()), finished_at = now(),
               stats = ${sql.json({ fulfilled_by: Number(job.id) })} where source_id = ${source} and status = 'queued'`;
    return stats;
  } catch (e) {
    await sql`update ingestion_jobs set status = 'failed', finished_at = now(), stats = ${sql.json(stats)}, error = ${String(e).slice(0, 2000)} where id = ${job.id}`;
    throw e;
  }
}

async function writeChunk(tx: Sql, part: Line[], stats: IngestStats) {
  const recRows = part.map((l) => ({
    source_id: l.record.source_id,
    external_id: l.record.external_id,
    source_url: l.record.source_url,
    retrieved_at: l.record.retrieved_at,
    content_hash: l.content_hash,
    metadata: tx.json(l.record.metadata as postgres.JSONValue),
  }));
  const recs = await tx<{ id: number; external_id: string }[]>`
    insert into source_records ${tx(recRows, "source_id", "external_id", "source_url", "retrieved_at", "content_hash", "metadata")}
    on conflict (source_id, external_id) do update set source_url = excluded.source_url, retrieved_at = excluded.retrieved_at,
      content_hash = excluded.content_hash, metadata = excluded.metadata
    returning id, external_id`;
  const recId = new Map(recs.map((r) => [r.external_id, r.id]));

  const withEntity = part.filter((l) => l.entity);
  if (!withEntity.length) return;
  const entRows = withEntity.map((l) => {
    const e = l.entity!;
    return {
      external_id: e.external_id,
      canonical_name: e.canonical_name,
      name_en: e.name_en,
      name_fr: e.name_fr,
      entity_type: e.entity_type,
      latitude: e.lat,
      longitude: e.lon,
      description: e.description,
      source_record_id: recId.get(l.record.external_id) ?? null,
    };
  });
  // A human verification (verified / rejected) is never reset by a re-ingest.
  const ents = await tx<{ id: number; external_id: string }[]>`
    insert into entities ${tx(entRows, "external_id", "canonical_name", "name_en", "name_fr", "entity_type", "latitude", "longitude", "description", "source_record_id")}
    on conflict (external_id) do update set canonical_name = excluded.canonical_name, name_en = excluded.name_en, name_fr = excluded.name_fr,
      entity_type = excluded.entity_type, latitude = excluded.latitude, longitude = excluded.longitude, description = excluded.description,
      source_record_id = excluded.source_record_id, last_updated_at = now()
    returning id, external_id`;
  const entId = new Map(ents.map((r) => [r.external_id, r.id]));
  const ids = [...entId.values()];
  stats.entities += ids.length;

  // Aliases and relationships of a changed entity are rewritten from its current record.
  await tx`delete from entity_aliases where entity_id = any(${ids})`;
  await tx`delete from entity_relationships where subject_id = any(${ids})`;

  const aliasRows: { entity_id: number; alias: string; normalized_alias: string; language: string | null; alias_type: string }[] = [];
  for (const l of withEntity) {
    const e = l.entity!;
    const seen = new Set<string>();
    for (const a of [{ alias: e.canonical_name, language: null, alias_type: "label" }, ...e.aliases]) {
      const key = normalizeAnswer(a.alias);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      aliasRows.push({ entity_id: entId.get(e.external_id)!, alias: a.alias, normalized_alias: key, language: a.language, alias_type: a.alias_type });
    }
  }
  for (const c of chunks(aliasRows, 1000)) {
    await tx`insert into entity_aliases ${tx(c, "entity_id", "alias", "normalized_alias", "language", "alias_type")} on conflict do nothing`;
  }
  stats.aliases += aliasRows.length;

  const objects = [...new Set(withEntity.flatMap((l) => l.entity!.relations.map((r) => r.object).filter((o): o is string => !!o)))];
  const objId = new Map(
    objects.length
      ? (await tx<{ id: number; external_id: string }[]>`select id, external_id from entities where external_id = any(${objects})`).map((r) => [r.external_id, r.id])
      : [],
  );
  const relRows = withEntity.flatMap((l) =>
    l.entity!.relations.map((r) => {
      const oid = r.object ? objId.get(r.object) ?? null : null;
      return {
        subject_id: entId.get(l.entity!.external_id)!,
        predicate: r.predicate,
        object_id: oid,
        object_value: oid ? null : (r.object ?? r.value),
        source_record_id: recId.get(l.record.external_id) ?? null,
      };
    }),
  );
  for (const c of chunks(relRows, 1000)) {
    await tx`insert into entity_relationships ${tx(c, "subject_id", "predicate", "object_id", "object_value", "source_record_id")} on conflict do nothing`;
  }
  stats.relations += relRows.length;
}

/** Turns literal object ids ("wikidata:Q340") into links once that entity exists. Safe to run any time. */
export async function resolveRelationships(sql: Sql): Promise<number> {
  const moved = await sql`
    insert into entity_relationships (subject_id, predicate, object_id, valid_from, valid_to, source_record_id, verification_status)
    select r.subject_id, r.predicate, e.id, r.valid_from, r.valid_to, r.source_record_id, r.verification_status
    from entity_relationships r join entities e on e.external_id = r.object_value
    where r.object_id is null
    on conflict do nothing`;
  await sql`delete from entity_relationships r using entities e where r.object_id is null and r.object_value = e.external_id`;
  return moved.count;
}

type LinkLine = { a: string; b: string; method: string; status: "auto" | "candidate"; distance_m: number | null; evidence: Record<string, unknown> };
const SOURCE_RANK: Record<string, number> = { wikidata: 0, "stm-gtfs": 1, "montreal-open-data": 2, osm: 3 };

/**
 * Loads etl/out/ingest/links.jsonl (from `etl:ingest`'s linking step). Rule-made links (auto / candidate) are
 * replaced by the current rules' output; a person's decision (confirmed / rejected) is never overridden. Then every
 * entity in a group joined by auto or confirmed links gets canonical_id = the group's representative (Wikidata first,
 * then GTFS, city data, OSM).
 */
export async function loadLinks(sql: Sql, links: LinkLine[], retry: Retry, log: Log) {
  const ext = [...new Set(links.flatMap((l) => [l.a, l.b]))];
  const idOf = new Map<string, number>();
  for (const part of chunks(ext, 5000)) {
    for (const r of await sql<{ id: number; external_id: string }[]>`select id, external_id from entities where external_id = any(${part})`) idOf.set(r.external_id, Number(r.id));
  }
  const rows = links
    .filter((l) => idOf.has(l.a) && idOf.has(l.b))
    .map((l) => {
      const [x, y] = [idOf.get(l.a)!, idOf.get(l.b)!].sort((p, q) => p - q);
      return { entity_a: x, entity_b: y, method: l.method, status: l.status, distance_m: l.distance_m, evidence: sql.json(l.evidence as postgres.JSONValue) };
    });
  const missing = links.length - rows.length;
  await retry("links", () =>
    sql.begin(async (tx) => {
      await tx`create temporary table incoming_links (entity_a bigint, entity_b bigint) on commit drop`;
      for (const part of chunks(rows, 1000)) {
        await tx`insert into incoming_links ${tx(part.map((r) => ({ entity_a: r.entity_a, entity_b: r.entity_b })), "entity_a", "entity_b")}`;
        await tx`insert into entity_links ${tx(part, "entity_a", "entity_b", "method", "status", "distance_m", "evidence")}
                 on conflict (entity_a, entity_b) do update set method = excluded.method, status = excluded.status,
                   distance_m = excluded.distance_m, evidence = excluded.evidence, updated_at = now()
                 where entity_links.status in ('auto', 'candidate')`;
      }
      // Rule-made links the current rules no longer propose are removed; human decisions stay.
      await tx`delete from entity_links l where l.status in ('auto', 'candidate')
               and not exists (select 1 from incoming_links i where i.entity_a = l.entity_a and i.entity_b = l.entity_b)`;
    }),
  log);
  const groups = await recomputeCanonical(sql);
  log(`links: ${rows.length} loaded (${missing} skipped: entity not loaded), ${groups} linked groups`);
}

/** Union-find over auto + confirmed links; sets canonical_id for grouped entities and clears it for the rest. */
export async function recomputeCanonical(sql: Sql): Promise<number> {
  const edges = await sql<{ a: string; b: string }[]>`select entity_a::text as a, entity_b::text as b from entity_links where status in ('auto', 'confirmed')`;
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    if (!parent.has(x)) parent.set(x, x);
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    for (let c = x; c !== r; ) {
      const next = parent.get(c)!;
      parent.set(c, r); // path compression
      c = next;
    }
    return r;
  };
  for (const e of edges) parent.set(find(e.a), find(e.b));
  const members = new Map<string, string[]>();
  for (const x of parent.keys()) members.set(find(x), [...(members.get(find(x)) ?? []), x]);
  const ids = [...parent.keys()];
  const src = new Map<string, string>();
  for (const part of chunks(ids, 5000)) {
    for (const r of await sql<{ id: string; source_id: string | null }[]>`
      select e.id::text as id, s.source_id from entities e left join source_records s on s.id = e.source_record_id where e.id = any(${part}::bigint[])`) src.set(r.id, r.source_id ?? "");
  }
  const assign: { id: string; canonical: string }[] = [];
  for (const xs of members.values()) {
    const canon = [...xs].sort((p, q) => (SOURCE_RANK[src.get(p)!] ?? 9) - (SOURCE_RANK[src.get(q)!] ?? 9) || Number(p) - Number(q))[0];
    for (const x of xs) assign.push({ id: x, canonical: canon });
  }
  await sql.begin(async (tx) => {
    await tx`update entities set canonical_id = null where canonical_id is not null`;
    for (const part of chunks(assign, 2000)) {
      await tx`update entities e set canonical_id = v.canonical::bigint
               from (select * from jsonb_to_recordset(${tx.json(part)}) as x(id text, canonical text)) v where e.id = v.id::bigint`;
    }
  });
  return members.size;
}

export async function ingest(sql: Sql, retry: Retry, log: Log = console.log, only: string[] = [], dir = join(import.meta.dirname, "..", "etl", "out", "ingest")) {
  // `--queued`: only the sources an admin asked to refresh (ingestion_jobs status 'queued').
  // `--list-queued`: just print those sources, space-separated (the daily workflow fetches them with the ETL first).
  if (only.includes("--queued") || only.includes("--list-queued")) {
    const q = await sql<{ source_id: string }[]>`select distinct source_id from ingestion_jobs where status = 'queued' and source_id is not null order by source_id`;
    const queued = q.map((r) => r.source_id).filter((x) => (SOURCES as readonly string[]).includes(x));
    if (only.includes("--list-queued")) return log(queued.join(" "));
    only = queued;
    if (!only.length) return log("no queued ingestion requests");
  }
  const wanted = only.length ? only : [...SOURCES];
  for (const s of wanted) if (!(SOURCES as readonly string[]).includes(s)) throw new Error(`unknown source ${s}`);
  for (const source of wanted) {
    const lines = readLines(join(dir, `${source}.jsonl`));
    if (!lines.length) {
      log(`${source}: no ingest file (run npm run etl:ingest)`);
      continue;
    }
    // GitHub Actions runs are recorded as 'schedule' (or 'workflow_dispatch'), local runs as 'manual'.
    const s = await ingestSource(sql, source, lines, retry, log, process.env.GITHUB_EVENT_NAME ?? "manual");
    log(`${source}: ${s.records} records (${s.unchanged} unchanged, ${s.written} written), ${s.entities} entities, ${s.aliases} aliases, ${s.relations} relations`);
  }
  log(`resolved ${await resolveRelationships(sql)} relationships to loaded entities`);
  const linksFile = join(dir, "links.jsonl");
  if (!only.length && existsSync(linksFile)) await loadLinks(sql, readFileSync(linksFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as LinkLine), retry, log);
}
