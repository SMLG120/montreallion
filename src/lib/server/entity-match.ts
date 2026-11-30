/**
 * Stage 4 of the answer validator: entity matching.
 *
 * A normalized input is accepted for an answer only when
 *   • it is a known name (label, alias, historical name…) of an ingested entity, and
 *   • every entity group carrying that name is the group of one and the same answer of this question
 *     (an answer's group = the entities in its `refs`, plus everything linked to them by auto/confirmed links).
 *
 * If the name also belongs to anything that is not this answer (another answer → ambiguous; something that is not an
 * answer at all → not decided), the stage does not accept. Names are matched exactly on the shared normalizer key;
 * no fuzzy matching happens here.
 */
import type { Sql } from "postgres";
import type { EntityLookup } from "../game/validate";

export async function entityMatch(sql: Sql, questionId: string, key: string): ReturnType<EntityLookup> {
  const rows = await sql<{ grp: string; slug: string | null }[]>`
    with hits as (
      select distinct coalesce(e.canonical_id, e.id) as grp
      from entity_aliases al join entities e on e.id = al.entity_id
      where al.normalized_alias = ${key}
    ), answer_groups as (
      select distinct a.slug, coalesce(e.canonical_id, e.id) as grp
      from answers a join entities e on e.external_id = any(a.refs)
      where a.question_id = ${questionId}
    )
    select h.grp::text as grp, ag.slug from hits h left join answer_groups ag on ag.grp = h.grp
    limit 50`;
  if (rows.length === 0) return { kind: "none" };
  const slugs = new Set(rows.map((r) => r.slug).filter((s): s is string => !!s));
  if (slugs.size > 1) return { kind: "ambiguous" };
  if (slugs.size === 0 || rows.some((r) => !r.slug)) return { kind: "none" }; // the name also means something else
  return { kind: "match", answerId: [...slugs][0] };
}

export const entityLookupFor = (sql: Sql, questionId: string): EntityLookup => (key) => entityMatch(sql, questionId, key);
