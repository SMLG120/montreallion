-- Montréallion 2.0, step 8: asynchronous unknown-answer verification. Additive and re-runnable.
--
-- The game path is unchanged: every answer is already stored in `submissions`. A worker harvests incorrect inputs from
-- there into `answer_submissions` (one row per question + normalized input), verifies them offline, and records every
-- decision in `answer_reviews`.

-- Who submitted each queued input (distinct players drive priority and the AI threshold; repeats by one player don't).
create table if not exists answer_submission_players (
  answer_submission_id bigint not null references answer_submissions (id) on delete cascade,
  player_id uuid not null references players (id) on delete cascade,
  primary key (answer_submission_id, player_id)
);

alter table answer_submissions add column if not exists player_count integer not null default 0 check (player_count >= 0);
-- The question content hash the AI last pre-screened this input against: no second paid call until the question changes.
alter table answer_submissions add column if not exists ai_reviewed_for text;
create index if not exists answer_submissions_queue_idx on answer_submissions (player_count desc, submission_count desc)
  where review_status = 'open' and validation_status = 'pending';
create index if not exists answer_submissions_question_open_idx on answer_submissions (question_id) where review_status = 'open';

-- Worker watermarks (e.g. the last `submissions.id` harvested), so a re-run never counts a submission twice.
create table if not exists worker_state (
  name text primary key check (char_length(name) between 1 and 60),
  last_id bigint not null default 0,
  updated_at timestamptz not null default now()
);

-- Aliases can now also come from a reviewed queue entry ('review') or an automatic entity match ('entity').
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'answer_aliases_source_check' and pg_get_constraintdef(oid) like '%entity%') then
    alter table answer_aliases drop constraint if exists answer_aliases_source_check;
    alter table answer_aliases add constraint answer_aliases_source_check check (source in ('seed', 'appeal', 'review', 'entity'));
  end if;
end $$;

do $$
declare t text;
begin
  foreach t in array array['answer_submission_players', 'worker_state'] loop
    execute format('alter table %I enable row level security', t);
    if exists (select 1 from pg_roles where rolname = 'anon') then execute format('revoke all on table %I from anon', t); end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then execute format('revoke all on table %I from authenticated', t); end if;
  end loop;
end $$;
