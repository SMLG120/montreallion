-- Montréallion 2.0, step 10: admin console. Additive and re-runnable.
--
-- Questions and answers come from versioned files and are rewritten by `db:seed`. Console changes are stored as
-- decisions that the seed re-applies, so they survive reseeding (like question_reviews and appeal aliases):
--   question_edits  text/translation/difficulty edits, pinned to the file content they were made against;
--   answer_merges   "answer B is the same thing as answer A" decisions.

create table if not exists question_edits (
  id bigint generated always as identity primary key,
  question_id text not null references questions (id) on delete cascade,
  -- Content hash of the file version the edit applies to. If the file changes, the edit is no longer applied
  -- (the new file wins, and the editor sees the edit as outdated) — never a silent merge.
  base_hash text not null,
  fields jsonb not null,
  reviewer text not null check (char_length(reviewer) between 1 and 80),
  note text check (char_length(note) <= 500),
  created_at timestamptz not null default now()
);
create index if not exists question_edits_latest_idx on question_edits (question_id, created_at desc, id desc);

create table if not exists answer_merges (
  id bigint generated always as identity primary key,
  question_id text not null references questions (id) on delete cascade,
  from_slug text not null,
  into_slug text not null,
  reviewer text not null check (char_length(reviewer) between 1 and 80),
  note text check (char_length(note) <= 500),
  created_at timestamptz not null default now(),
  check (from_slug <> into_slug),
  unique (question_id, from_slug)
);

-- AI settings chosen in the console (one row). Null = use the environment default. The API key is never stored here.
create table if not exists ai_settings (
  id boolean primary key default true check (id),
  enabled boolean,
  model text check (char_length(model) <= 80),
  effort text check (effort in ('low', 'medium', 'high')),
  monthly_budget_usd numeric(8, 2) check (monthly_budget_usd >= 0 and monthly_budget_usd <= 1000),
  max_requests_per_run integer check (max_requests_per_run between 0 and 10000),
  min_players integer check (min_players between 1 and 1000),
  updated_by text check (char_length(updated_by) <= 80),
  updated_at timestamptz not null default now()
);

-- Merged answers' labels become aliases of the surviving answer.
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'answer_aliases_source_check' and pg_get_constraintdef(oid) like '%merge%') then
    alter table answer_aliases drop constraint if exists answer_aliases_source_check;
    alter table answer_aliases add constraint answer_aliases_source_check check (source in ('seed', 'appeal', 'review', 'entity', 'merge'));
  end if;
end $$;

do $$
declare t text;
begin
  foreach t in array array['question_edits', 'answer_merges', 'ai_settings'] loop
    execute format('alter table %I enable row level security', t);
    if exists (select 1 from pg_roles where rolname = 'anon') then execute format('revoke all on table %I from anon', t); end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then execute format('revoke all on table %I from authenticated', t); end if;
  end loop;
end $$;
