-- Montréallion 2.0, step 3: knowledge-engine schema (entities, provenance, jobs, unknown-answer queue, AI usage).
-- Additive and idempotent: new tables and nullable columns only; the existing game schema is unchanged.
-- Like every table here, the new ones are server-only: RLS on, no policies and no grants for client roles.
-- Brief → existing names: question_text_en/fr = questions.prompt_en/fr; status = review_status;
-- canonical_answer = answers.label_en; answer_aliases.normalized_alias = normalized_key; player statistics = answer_stats.

create extension if not exists pg_trgm;

-- External data sources (one row per connector).
create table if not exists data_sources (
  id text primary key check (id ~ '^[a-z0-9-]{2,40}$'),       -- e.g. wikidata, wikipedia, montreal-open-data, osm, stm-gtfs
  name text not null,
  base_url text not null,
  license text not null,
  attribution text not null,
  enabled boolean not null default true,
  created_at timestamptz not null default now()
);

-- One fetched record per (source, external id); content_hash drives incremental sync.
create table if not exists source_records (
  id bigint generated always as identity primary key,
  source_id text not null references data_sources (id),
  external_id text not null check (char_length(external_id) between 1 and 300),
  source_url text not null,
  retrieved_at timestamptz not null,
  content_hash text not null,
  metadata jsonb not null default '{}',
  unique (source_id, external_id)
);

-- Canonical real-world things (stations, parks, people, ...). external_id is the merge key ("wikidata:Q340",
-- "gtfs:STATION_M146"); entities are only merged on shared external ids or reviewed links, never on names alone.
create table if not exists entities (
  id bigint generated always as identity primary key,
  external_id text not null unique check (external_id ~ '^[a-z0-9-]+:[^\s]+$'),
  canonical_name text not null,
  name_en text,
  name_fr text,
  entity_type text not null check (char_length(entity_type) between 2 and 60),
  latitude double precision check (latitude between -90 and 90),
  longitude double precision check (longitude between -180 and 180),
  description text,
  source_record_id bigint references source_records (id) on delete set null,
  verification_status text not null default 'unverified' check (verification_status in ('unverified', 'verified', 'rejected')),
  created_at timestamptz not null default now(),
  last_updated_at timestamptz not null default now()
);
create index if not exists entities_type_idx on entities (entity_type);

create table if not exists entity_aliases (
  id bigint generated always as identity primary key,
  entity_id bigint not null references entities (id) on delete cascade,
  alias text not null,
  normalized_alias text not null check (normalized_alias <> ''),
  language text check (language in ('en', 'fr')),
  alias_type text not null default 'alias' check (alias_type in ('label', 'alias', 'abbreviation', 'historical', 'surname')),
  unique (entity_id, normalized_alias)
);
create index if not exists entity_aliases_key_idx on entity_aliases (normalized_alias);
create index if not exists entity_aliases_trgm_idx on entity_aliases using gin (normalized_alias gin_trgm_ops);

-- Sourced facts between entities ("Berri-UQAM" served_by "Green Line"), or to a literal value ("opened" 1966).
create table if not exists entity_relationships (
  id bigint generated always as identity primary key,
  subject_id bigint not null references entities (id) on delete cascade,
  predicate text not null check (predicate ~ '^[a-z0-9_:-]{2,60}$'),
  object_id bigint references entities (id) on delete cascade,
  object_value text,
  valid_from date,
  valid_to date,
  source_record_id bigint references source_records (id) on delete set null,
  verification_status text not null default 'unverified' check (verification_status in ('unverified', 'verified', 'rejected')),
  created_at timestamptz not null default now(),
  check ((object_id is null) <> (object_value is null))
);
create unique index if not exists entity_relationships_unique on entity_relationships (subject_id, predicate, coalesce(object_id, 0), coalesce(object_value, ''));
create index if not exists entity_relationships_object_idx on entity_relationships (object_id, predicate);

-- Link answers to entities (nullable: hand-written answers may have none).
alter table answers add column if not exists entity_id bigint references entities (id) on delete set null;
create index if not exists answers_entity_idx on answers (entity_id);
alter table answer_aliases add column if not exists language text check (language in ('en', 'fr'));
create index if not exists answer_aliases_trgm_idx on answer_aliases using gin (normalized_key gin_trgm_ops);

-- Question metadata from the brief.
alter table questions add column if not exists question_type text not null default 'name-any';
alter table questions add column if not exists explanation_en text;
alter table questions add column if not exists explanation_fr text;
alter table questions add column if not exists last_verified_at timestamptz;
create index if not exists questions_prompt_fts_idx on questions
  using gin (to_tsvector('simple', coalesce(prompt_en, '') || ' ' || coalesce(prompt_fr, '')));

-- Unknown-answer queue: one row per (question, normalized input), however many players typed it.
-- Per-player submissions stay in `submissions`; this table holds the review state of the input itself.
create table if not exists answer_submissions (
  id bigint generated always as identity primary key,
  question_id text not null references questions (id) on delete cascade,
  normalized_answer text not null check (normalized_answer <> ''),
  sample_input text not null check (char_length(sample_input) <= 200),
  first_player_id uuid references players (id) on delete set null,
  submission_count integer not null default 1 check (submission_count >= 1),
  validation_status text not null default 'pending'
    check (validation_status in ('pending', 'entity_match', 'accepted', 'incorrect', 'duplicate', 'ambiguous', 'outdated', 'valid_missing')),
  review_status text not null default 'open' check (review_status in ('open', 'auto', 'reviewed')),
  answer_id bigint references answers (id) on delete set null,
  entity_id bigint references entities (id) on delete set null,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  unique (question_id, normalized_answer)
);
create index if not exists answer_submissions_open_idx on answer_submissions (last_seen_at desc) where review_status = 'open';

-- Every decision on a queued input: by a person, the entity matcher, or an AI pre-screen (advisory only).
create table if not exists answer_reviews (
  id bigint generated always as identity primary key,
  answer_submission_id bigint not null references answer_submissions (id) on delete cascade,
  reviewer text not null check (char_length(reviewer) between 1 and 80), -- 'admin:<name>', 'entity-match', 'ai:<model>'
  decision text not null check (decision in ('valid', 'incorrect', 'duplicate', 'ambiguous', 'outdated', 'valid_missing', 'needs_review')),
  confidence numeric(4, 3) check (confidence between 0 and 1),
  canonical_answer text,
  reasoning text check (char_length(reasoning) <= 4000),
  evidence jsonb not null default '[]',
  created_at timestamptz not null default now()
);
create index if not exists answer_reviews_submission_idx on answer_reviews (answer_submission_id, created_at desc);

-- Job tracking for ingestion and generation runs.
create table if not exists ingestion_jobs (
  id bigint generated always as identity primary key,
  source_id text references data_sources (id),
  job_type text not null check (job_type in ('full', 'incremental', 'quality-check')),
  status text not null default 'queued' check (status in ('queued', 'running', 'succeeded', 'failed')),
  triggered_by text not null default 'manual',
  started_at timestamptz,
  finished_at timestamptz,
  stats jsonb not null default '{}',
  error text,
  created_at timestamptz not null default now()
);
create index if not exists ingestion_jobs_recent_idx on ingestion_jobs (created_at desc);

create table if not exists generation_jobs (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('template', 'llm-draft', 'explanation', 'difficulty')),
  status text not null default 'queued' check (status in ('queued', 'running', 'succeeded', 'failed')),
  model text,
  triggered_by text not null default 'manual',
  candidates integer not null default 0,
  accepted integer not null default 0,
  started_at timestamptz,
  finished_at timestamptz,
  stats jsonb not null default '{}',
  error text,
  created_at timestamptz not null default now()
);
create index if not exists generation_jobs_recent_idx on generation_jobs (created_at desc);

-- LLM spend, for budgets and the admin AI page.
create table if not exists ai_usage (
  id bigint generated always as identity primary key,
  purpose text not null check (purpose in ('referee', 'generation', 'explanation', 'other')),
  provider text not null,
  model text not null,
  input_tokens integer not null default 0 check (input_tokens >= 0),
  output_tokens integer not null default 0 check (output_tokens >= 0),
  cost_usd numeric(10, 6) not null default 0 check (cost_usd >= 0),
  ok boolean not null default true,
  created_at timestamptz not null default now()
);
create index if not exists ai_usage_day_idx on ai_usage (created_at);

-- The brief's player_answer_statistics, over the existing per-answer stats (distinct players drive observed rarity).
create or replace view player_answer_statistics as
  select s.answer_id, s.question_id, s.correct_count as submissions, s.players, q.attempts as question_attempts,
         case when q.attempts > 0 then round(s.players::numeric / q.attempts, 4) end as discovery_rate, s.updated_at
  from answer_stats s left join question_stats q on q.question_id = s.question_id;

do $$
declare t text;
begin
  foreach t in array array['data_sources', 'source_records', 'entities', 'entity_aliases', 'entity_relationships',
                           'answer_submissions', 'answer_reviews', 'ingestion_jobs', 'generation_jobs', 'ai_usage',
                           -- account_players (accounts migration) was the one table without RLS; the app reads it as owner.
                           'account_players'] loop
    execute format('alter table %I enable row level security', t);
    if exists (select 1 from pg_roles where rolname = 'anon') then execute format('revoke all on table %I from anon', t); end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then execute format('revoke all on table %I from authenticated', t); end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'anon') then revoke all on player_answer_statistics from anon; end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then revoke all on player_answer_statistics from authenticated; end if;
end $$;

insert into data_sources (id, name, base_url, license, attribution) values
  ('wikidata', 'Wikidata', 'https://query.wikidata.org/sparql', 'CC0 1.0', 'Wikidata contributors'),
  ('wikipedia', 'Wikipedia', 'https://en.wikipedia.org/w/api.php', 'CC BY-SA 4.0 (facts only reused)', 'Wikipedia contributors'),
  ('montreal-open-data', 'Données ouvertes de la Ville de Montréal', 'https://donnees.montreal.ca/', 'CC BY 4.0', 'Ville de Montréal'),
  ('osm', 'OpenStreetMap (Overpass API)', 'https://overpass-api.de/api/interpreter', 'ODbL 1.0', '© OpenStreetMap contributors'),
  ('stm-gtfs', 'STM GTFS', 'https://www.stm.info/en/about/developers', 'CC BY 4.0', 'Société de transport de Montréal')
on conflict (id) do nothing;
