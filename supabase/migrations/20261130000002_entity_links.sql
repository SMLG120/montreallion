-- Montréallion 2.0, step 5: cross-source entity links. Entities are never physically merged: each source keeps its
-- own row and provenance; a link records that two rows are one real-world thing, and canonical_id points every
-- member of a linked group at one representative row. Additive and re-runnable.

alter table entities add column if not exists canonical_id bigint references entities (id) on delete set null;
create index if not exists entities_canonical_idx on entities (canonical_id);

create table if not exists entity_links (
  id bigint generated always as identity primary key,
  entity_a bigint not null references entities (id) on delete cascade,
  entity_b bigint not null references entities (id) on delete cascade,
  method text not null check (method in ('shared_id', 'name_coords', 'name_unique', 'name_nearby', 'person_name', 'manual')),
  -- auto: proposed by a deterministic rule; candidate: needs a person; confirmed / rejected: decided by a person
  -- (a re-run never overrides confirmed or rejected).
  status text not null check (status in ('auto', 'candidate', 'confirmed', 'rejected')),
  distance_m numeric(9, 1),
  evidence jsonb not null default '{}',
  reviewed_by text check (char_length(reviewed_by) <= 80),
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (entity_a < entity_b),
  unique (entity_a, entity_b)
);
create index if not exists entity_links_review_idx on entity_links (created_at) where status = 'candidate';
create index if not exists entity_links_b_idx on entity_links (entity_b);

do $$
begin
  alter table entity_links enable row level security;
  if exists (select 1 from pg_roles where rolname = 'anon') then revoke all on table entity_links from anon; end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then revoke all on table entity_links from authenticated; end if;
end $$;
