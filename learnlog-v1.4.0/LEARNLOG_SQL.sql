-- ================================================================
-- LearnLog v1.4.0 — COMPLETE SQL SCRIPT (Supabase / Postgres)
-- Paste this ENTIRE file into the Supabase SQL Editor and click RUN.
-- Safe to re-run: uses IF NOT EXISTS / CREATE OR REPLACE throughout,
-- and every v1.1.0 addition is an idempotent ALTER, so running it over a
-- live v1.0.0 project is a migration, not a reset. No data is touched.
--
-- What changed vs v1.3:
--   * COHORTS. public.studies holds one row per participant group. A
--     participant enters their study id at sign-in and sees only that
--     cohort's topics and contexts (plus anything with study_id null,
--     which every cohort sees). One extension build serves every group.
--
-- What changed vs v1.2:
--   * CONTEXTS ARE NOW SERVER-SIDE. Section B2b holds the list; edit it in
--     the dashboard and clients pick it up with no rebuild, exactly like
--     preset topics. Read-only to participants.
--   * IST reporting views (ist_ prefix) and human-readable timestamps.
--
-- What changed vs v1.1:
--   * ATTACHMENT STORAGE. Images, PDFs, archives and Office documents are
--     now captured as files into a private `attachments` bucket, with the
--     event row carrying storage_path + sha256. attachments_v resolves it.
--
-- What changed vs v1.0:
--   * PRESET TOPICS. The study admin sets the topic list (e.g. "Digital
--     Design") in section B2; every participant sees it, nobody can edit
--     it from the extension. Participant-created topics still work.
--   * CONTEXT. events.context records WHY the chat happened — tutorial,
--     self_study, lab, lecture — chosen alongside the topic on the same
--     per-chat prompt and stamped on every row of that conversation.
--     Threaded through turns_complete, cqdi_inputs_v and the rest.
--
-- What changed vs v0.8:
--   * AUTH-BASED IDENTITY. Rows are owned by auth.uid() (the Supabase
--     user id). The same login on any device = same participant_id, so
--     lab PC + personal laptop collate automatically.
--   * RLS now lets an AUTHENTICATED user INSERT and READ *their own*
--     rows (needed for the participant "My Data" view/download), and
--     nobody else's. The anon key alone can no longer read anything.
--   * TOPICS table: per-participant topic streams that group chats
--     across conversations and across LLMs (chatgpt/claude/gemini).
--   * topic_id + participant_id on every event.
--   * COMPLETENESS: source column + supersede-aware views + a
--     completeness audit so you can prove every turn is network-complete
--     before analysis.
--
-- SECTIONS
--   A. events table + indexes
--   B. topics table
--   C. Row-Level Security (auth-scoped)
--   D. Dedupe guard
--   E. Analysis views (turns_complete, turns_all, capture_quality,
--      completeness_audit, cqdi_inputs_v, topic_streams_v, behavior_v,
--      conversations_v, participants_v, scrollback_v, attachments_v)
--   F. Monitoring queries
-- ================================================================


-- ================================================================
-- A. EVENTS TABLE
-- ================================================================
create table if not exists public.events (
  id                    bigint generated always as identity primary key,
  inserted_at           timestamptz not null default now(),
  participant_id        uuid,                 -- = auth.uid(); cross-device identity
  study_id              text,
  session_id            text,
  platform              text,                 -- chatgpt | claude | gemini
  conversation_id       text,
  topic_id              text,                 -- groups chats across LLMs
  context               text,                 -- tutorial | self_study | lab | lecture
  event_type            text,                 -- turn | focus | idle | copy_from_ai |
                                              -- regenerate | edit_message | navigation |
                                              -- scrollback | attachment | visibility
  ts                    bigint,               -- client epoch ms (UTC) — TRUE ordering key
  tz_offset_min         int,                  -- minutes EAST of UTC (IST = 330)
  local_hour            int,                  -- 0-23 in the participant's local time
  local_dow             int,                  -- 0=Sun .. 6=Sat, local
  held_pre_consent      boolean,              -- captured before the chat consent answer
  url_path              text,
  consent_version       text,
  client_version        text,
  payload               jsonb                 -- event-specific fields
);

-- Migration path for a project created before v1.1.0. `create table if not
-- exists` above is a no-op on an existing table, so the column has to be
-- added explicitly. Nullable by design: rows captured before this release,
-- and worker rows such as heartbeats, legitimately have no context.
alter table public.events add column if not exists context text;

create index if not exists events_participant_idx on public.events (participant_id);
create index if not exists events_session_idx     on public.events (session_id);
create index if not exists events_type_idx        on public.events (event_type);
create index if not exists events_platform_idx    on public.events (platform);
create index if not exists events_ts_idx          on public.events (ts);
create index if not exists events_conv_idx        on public.events (conversation_id);
create index if not exists events_topic_idx       on public.events (topic_id);
create index if not exists events_context_idx     on public.events (context);


-- ================================================================
-- B. TOPICS TABLE
-- Topic labels. A topic groups all logged chats on the same subject,
-- across conversations and across LLMs.
--
-- Two kinds of row live here:
--   * PRESET topics (is_preset = true, user_id null) — set by the study
--     admin, visible to every participant, editable only from the
--     dashboard / service_role. This is how a course topic such as
--     "Digital Design" is pushed to the whole cohort without a rebuild.
--   * PARTICIPANT topics (is_preset = false, user_id = auth.uid()) — the
--     existing per-participant behaviour, unchanged.
--
-- One table rather than two, deliberately: events.topic_id already points
-- here, topic_streams_v already joins here, and the offline-topic
-- reconciliation already writes here. A second table would have needed all
-- three reworked for no gain.
-- ================================================================
create table if not exists public.topics (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null,                  -- = auth.uid()
  label       text not null,
  keywords    text[],                          -- for related-topic suggestion
  created_at  timestamptz not null default now()
);

-- v1.1.0 migration. A preset topic has no owner, so user_id must become
-- nullable; the RLS policies below are what keep participant rows private.
alter table public.topics add column if not exists is_preset  boolean not null default false;
alter table public.topics add column if not exists study_id   text;
alter table public.topics add column if not exists sort_order int;
alter table public.topics add column if not exists active     boolean not null default true;
alter table public.topics alter column user_id drop not null;

create index if not exists topics_user_idx   on public.topics (user_id);
create index if not exists topics_preset_idx on public.topics (is_preset, study_id, sort_order);

-- Makes the seed block below genuinely re-runnable: re-running the file
-- must not create a second "Digital Design". Case-insensitive because an
-- admin retyping a label will not reproduce the capitalisation exactly.
create unique index if not exists topics_preset_label_uidx
  on public.topics (study_id, lower(label))
  where is_preset;


-- ================================================================
-- B0. STUDIES (COHORTS)  (v1.4.0)  ** EDIT THIS BLOCK **
-- One row per group of participants. A participant enters their study id at
-- sign-in, and from then on sees only the topics and contexts belonging to
-- that cohort — plus anything marked shared (study_id null).
--
-- The table exists so the id can be VALIDATED. Without it a student who
-- typed "btech2026" instead of "btech-2026" would sign in happily, see an
-- empty topic list, and have every row stamped with a cohort that does not
-- exist. That is silent data corruption discovered at analysis time.
-- ================================================================
create table if not exists public.studies (
  id          text primary key,          -- what the participant types
  label       text not null,             -- shown back to them for confirmation
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);

insert into public.studies (id, label, active) values
  ('pilot-2026', 'Pilot cohort 2026', true),
  ('btech-2026', 'B.Tech cohort 2026', true),
  ('phd-2026',   'PhD cohort 2026',   true)
on conflict (id) do nothing;

-- Read-only to participants: they must be able to check the id they typed,
-- but not add, rename or retire a cohort.
alter table public.studies enable row level security;
drop policy if exists "studies readable" on public.studies;
create policy "studies readable" on public.studies for select to authenticated using (true);


-- ================================================================
-- B2b. LEARNING CONTEXTS — ALSO ADMIN-CONTROLLED  (v1.3.0)  ** EDIT THIS **
-- The context records WHY a chat happened. Like topics, the list now lives
-- here so it can be changed mid-study without rebuilding the extension.
--
-- READ THIS BEFORE EDITING. `id` is the analytical variable: it is what
-- lands in events.context and what every analysis groups by.
--   * `label` may be reworded freely at any time — it is display-only.
--   * ADDING a context mid-study is safe.
--   * RETIRING one is safe: set active = false, and rows already recorded
--     against it keep their value.
--   * CHANGING or REUSING an existing `id` is NOT safe. It silently splits
--     or merges categories, and nothing in the data will show that it
--     happened. If a category's meaning changes, retire the old id and add
--     a new one instead.
-- ================================================================
create table if not exists public.contexts (
  id          text primary key,               -- STABLE analytical value
  label       text not null,                  -- display-only; safe to reword
  study_id    text,
  sort_order  int,
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);
create index if not exists contexts_active_idx on public.contexts (active, study_id, sort_order);

-- study_id NULL means SHARED — every cohort sees it. Keeping the four core
-- contexts shared is deliberate: they mean the same thing for a B.Tech and a
-- PhD student, and cross-cohort comparison stays clean. Give a context a
-- specific study_id only when it genuinely applies to one group alone.
insert into public.contexts (id, label, study_id, sort_order, active) values
  ('tutorial',   'Tutorial',                null, 10, true),
  ('self_study', 'Self study',              null, 20, true),
  ('lab',        'Lab',                     null, 30, true),
  ('lecture',    'Understanding a lecture', null, 40, true)
  -- cohort-specific examples:
  -- , ('coursework',   'Coursework',        'btech-2026', 50, true)
  -- , ('thesis',       'Thesis work',       'phd-2026',   50, true)
  -- , ('lit_review',   'Literature review', 'phd-2026',   60, true)
on conflict (id) do nothing;

-- Read-only to participants. There is no insert/update/delete policy, so
-- the anon and authenticated roles cannot alter the list at all; edits come
-- from the dashboard or the service_role key, which bypass RLS.
alter table public.contexts enable row level security;
drop policy if exists "contexts readable" on public.contexts;
create policy "contexts readable" on public.contexts for select to authenticated using (true);


-- ================================================================
-- B3. ATTACHMENT STORAGE  (v1.2.0)
-- Binary attachments — images, PDFs, archives, Office documents — live in
-- Supabase Storage, NOT in the events table. The event row carries only a
-- path and a sha256. Base64 in the payload would inflate every file by a
-- third, would make the non-turn fingerprint md5() an entire file on each
-- insert, and would put megabyte rows inside the table turns_complete
-- full-scans.
--
-- Objects are content-addressed at {participant_id}/{sha256}.{ext}: thirty
-- students uploading the same lab handout store it once, and a retry after
-- an ambiguous failure lands on the same path instead of duplicating.
--
-- The bucket is PRIVATE. Reading a file requires either a signed URL or the
-- service_role key; there is no public URL.
-- ================================================================
insert into storage.buckets (id, name, public)
values ('attachments', 'attachments', false)
on conflict (id) do nothing;

-- Participants may write and read ONLY their own prefix. The first path
-- segment is the participant's uuid, so this mirrors the events RLS exactly.
drop policy if exists "own attachments insert" on storage.objects;
create policy "own attachments insert" on storage.objects for insert to authenticated
  with check (bucket_id = 'attachments' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "own attachments select" on storage.objects;
create policy "own attachments select" on storage.objects for select to authenticated
  using (bucket_id = 'attachments' and (storage.foldername(name))[1] = auth.uid()::text);

-- Update is required for the upsert path: identical bytes re-uploaded must
-- succeed rather than error, which is what makes retries safe.
drop policy if exists "own attachments update" on storage.objects;
create policy "own attachments update" on storage.objects for update to authenticated
  using (bucket_id = 'attachments' and (storage.foldername(name))[1] = auth.uid()::text)
  with check (bucket_id = 'attachments' and (storage.foldername(name))[1] = auth.uid()::text);

-- Deliberately NO delete policy: a participant withdrawing goes through the
-- documented withdrawal procedure (Part 5 of BACKEND_SETUP.md), which removes
-- rows and objects together. Silent client-side deletion would leave event
-- rows pointing at objects that no longer exist.


-- ================================================================
-- C. ROW-LEVEL SECURITY (auth-scoped)
-- ================================================================
alter table public.events enable row level security;
alter table public.topics enable row level security;

-- events: an authenticated user may INSERT rows stamped with their own id
drop policy if exists "own insert events" on public.events;
create policy "own insert events"
  on public.events for insert
  to authenticated
  with check (participant_id = auth.uid());

-- events: an authenticated user may READ only their own rows
drop policy if exists "own read events" on public.events;
create policy "own read events"
  on public.events for select
  to authenticated
  using (participant_id = auth.uid());

-- topics: read own rows PLUS every preset topic; write own rows only.
--
-- The write policies all carry `is_preset = false`. Without it a
-- participant could insert a row with their own user_id and is_preset
-- true, and it would immediately become visible to all 200 participants
-- through the select policy — a participant able to edit the study's
-- topic list. Presets are therefore writable only from the dashboard or
-- with the service_role key, which bypass RLS.
drop policy if exists "own topics select" on public.topics;
create policy "own topics select" on public.topics for select to authenticated
  using (user_id = auth.uid() or is_preset);

drop policy if exists "own topics insert" on public.topics;
create policy "own topics insert" on public.topics for insert to authenticated
  with check (user_id = auth.uid() and is_preset = false);

drop policy if exists "own topics update" on public.topics;
create policy "own topics update" on public.topics for update to authenticated
  using (user_id = auth.uid() and is_preset = false)
  with check (user_id = auth.uid() and is_preset = false);

drop policy if exists "own topics delete" on public.topics;
create policy "own topics delete" on public.topics for delete to authenticated
  using (user_id = auth.uid() and is_preset = false);


-- ----------------------------------------------------------------
-- B2. PRESET TOPICS — THE ADMIN'S LIST  ** EDIT THIS BLOCK **
-- These are the topics every participant sees in the "log this chat?"
-- prompt. Add, rename or retire them here at any point during the study;
-- clients pick the change up on their next prompt, with no reinstall.
--
-- To retire a topic without breaking the rows already recorded against
-- it, set active = false rather than deleting it:
--   update public.topics set active = false
--    where is_preset and label = 'Digital Design';
-- ----------------------------------------------------------------
-- study_id decides WHICH COHORT sees each topic. NULL means every cohort.
insert into public.topics (user_id, label, keywords, is_preset, study_id, sort_order, active)
values
  (null, 'Digital Design', array['digital','design','logic','verilog','fsm','combinational','sequential'], true, 'btech-2026', 10, true)
  -- B.Tech only:
  -- , (null, 'Microprocessors', array['microprocessor','assembly','isa','interrupt'], true, 'btech-2026', 20, true)
  -- PhD only:
  -- , (null, 'Research Methods', array['methodology','experiment','statistics'], true, 'phd-2026', 20, true)
  -- Shared by every cohort (study_id null):
  -- , (null, 'Academic Writing', array['writing','paper','thesis'], true, null, 90, true)
on conflict do nothing;

-- Researcher read access: you read all data from the dashboard using your
-- privileged (service_role) login, which bypasses RLS. No extra policy
-- needed. If you want a dedicated analyst login, add a policy keyed to a
-- specific role or a researchers table here.


-- ================================================================
-- D. DEDUPE GUARD
-- A content fingerprint rejects duplicate INSERTs from retry logic.
-- NB: completeness "is_update" rows intentionally differ in payload, so
-- a superseding (more complete) copy is NOT rejected — it inserts as a
-- new row and the *_complete views pick the winner. History is preserved.
-- ================================================================
-- TURN events are identified by their POSITION AND CONTENT, deliberately
-- excluding the volatile capture timestamp and session. Re-opening a chat
-- re-delivers its whole history from the server; with ts in the key every
-- reload inserted a fresh copy of every turn (projected ~1.7 GB for this
-- cohort, five times over the free-tier ceiling). Keyed this way a reload is
-- byte-identical and is ignored, while a MORE COMPLETE copy of a turn has
-- different text, so it lands as a new version and turns_complete picks the
-- winner. The audit trail is preserved; the duplication is not.
--
-- NON-TURN events (focus, idle, scrollback...) are genuinely distinct
-- occurrences, so they keep the timestamp in their key.
alter table public.events
  add column if not exists fingerprint text
  generated always as (
    case when event_type = 'turn' then
      md5(
        'turn|' ||
        coalesce(participant_id::text,        '') || '|' ||
        coalesce(conversation_id,             '') || '|' ||
        coalesce(payload->>'role',            '') || '|' ||
        coalesce(payload->>'turn_index',      '') || '|' ||
        md5(coalesce(payload->>'text',        ''))
      )
    else
      md5(
        coalesce(participant_id::text, '') || '|' ||
        coalesce(session_id,    '') || '|' ||
        coalesce(event_type,    '') || '|' ||
        coalesce(ts::text,      '') || '|' ||
        coalesce(payload::text, '')
      )
    end
  ) stored;
create unique index if not exists events_fingerprint_uidx on public.events (fingerprint);


-- ================================================================
-- E. ANALYSIS VIEWS
-- ================================================================
-- Views are DROPPED before being recreated. `create or replace view` cannot
-- change a view's column names, types or order, so a mid-study view update
-- would fail with "cannot change name of view column". Over a five-month
-- deployment the schema WILL be revised; dropping first is what makes this
-- file genuinely re-runnable. No data is affected — these are views.
drop view if exists public.cohort_health_v   cascade;
drop view if exists public.heartbeat_v       cascade;
drop view if exists public.time_of_day_v     cascade;
drop view if exists public.participants_v    cascade;
drop view if exists public.conversations_v   cascade;
drop view if exists public.daily_ist         cascade;
drop view if exists public.events_ist        cascade;
drop view if exists public.turns_ist         cascade;
drop view if exists public.attachments_v     cascade;
drop view if exists public.scrollback_v      cascade;
drop view if exists public.behavior_v        cascade;
drop view if exists public.topic_streams_v   cascade;
drop view if exists public.cqdi_inputs_v     cascade;
drop view if exists public.completeness_audit cascade;
drop view if exists public.capture_quality   cascade;
drop view if exists public.turns_all         cascade;
drop view if exists public.turns_complete    cascade;

-- ----------------------------------------------------------------
-- E1. turns_complete  — YOUR PRIMARY ANALYSIS DATASET
-- One row per logical turn, choosing the MOST COMPLETE captured copy:
--   rank: conv_fetch(4) > stream+verified(3) > stream(2) > dom(1);
--   ties broken by longest text. This is where the three capture
--   sources reconcile into a single trustworthy transcript.
-- ----------------------------------------------------------------
create or replace view public.turns_complete as
with t as (
  select
    participant_id, study_id, platform, conversation_id, topic_id, context, session_id,
    (payload->>'turn_index')::int            as turn_index,
    payload->>'role'                         as role,
    payload->>'text'                         as text,
    (payload->>'char_len')::int              as char_len,
    payload->>'source'                       as source,
    payload->>'capture_method'               as capture_method,
    (payload->>'verified')::bool             as verified,
    payload->>'model'                        as model,
    (payload->>'reading_time_ms')::int       as reading_ms,
    (payload->>'composition_time_ms')::int   as compose_ms,
    (payload->>'edits')::int                 as edits,
    (payload->>'paste_into_input')::int      as paste_in,
    (payload->>'away_during_reply')::bool    as away_during_reply,
    ts, tz_offset_min, local_hour, local_dow, held_pre_consent, inserted_at,
    case payload->>'source'
      when 'conv_fetch' then 4
      when 'stream' then (case when (payload->>'verified')::bool then 3 else 2 end)
      else 1 end                             as src_rank
  from public.events
  where event_type = 'turn'
),
ranked as (
  select *,
    row_number() over (
      partition by participant_id, conversation_id, role, turn_index
      order by src_rank desc, char_len desc nulls last, inserted_at desc
    ) as rn
  from t
)
select
  participant_id, study_id, platform, conversation_id, topic_id, context, session_id,
  turn_index, role, text, char_len, source, capture_method, verified, model,
  reading_ms, compose_ms, edits, paste_in, away_during_reply,
  ts, tz_offset_min, local_hour, local_dow, held_pre_consent, inserted_at
from ranked
where rn = 1
order by participant_id, conversation_id, turn_index;


-- ----------------------------------------------------------------
-- E2. turns_all — every captured copy (QA / coverage audit)
-- ----------------------------------------------------------------
create or replace view public.turns_all as
select
  participant_id, platform, conversation_id, topic_id, context,
  (payload->>'turn_index')::int  as turn_index,
  payload->>'role'               as role,
  payload->>'source'             as source,
  payload->>'capture_method'     as capture_method,
  (payload->>'verified')::bool   as verified,
  (payload->>'is_update')::bool  as is_update,
  payload->>'text'               as text,
  (payload->>'char_len')::int    as char_len,
  payload->>'model'              as model,
  ts, inserted_at
from public.events
where event_type = 'turn'
order by participant_id, conversation_id, (payload->>'turn_index')::int, inserted_at;


-- ----------------------------------------------------------------
-- E3. capture_quality — parser-health dashboard, per platform+role
-- pct_verified < 80% on a platform -> that parser needs updating.
-- ----------------------------------------------------------------
create or replace view public.capture_quality as
with best as (select * from public.turns_complete)
select
  platform,
  count(*)                                                  as total_turns,
  count(*) filter (where verified)                          as verified_turns,
  round(100.0*count(*) filter (where verified)/nullif(count(*),0),1) as pct_verified,
  count(*) filter (where role='learner')                   as learner_turns,
  count(*) filter (where role='ai')                        as ai_turns,
  count(*) filter (where source='conv_fetch')              as from_conv_fetch,
  count(*) filter (where source='stream')                  as from_stream,
  count(*) filter (where source='dom')                     as from_dom
from best
group by platform
order by platform;


-- ----------------------------------------------------------------
-- E4. completeness_audit — PROVE completeness before analysis
-- Flags any turn whose winning copy is DOM-only (not network-complete),
-- and any conversation that contains such a turn.
-- ----------------------------------------------------------------
create or replace view public.completeness_audit as
select
  participant_id, platform, conversation_id, topic_id,
  count(*)                                          as turns,
  count(*) filter (where source='dom')             as dom_only_turns,
  count(*) filter (where not verified)             as unverified_turns,
  bool_or(source='dom')                            as has_dom_only,
  round(100.0*count(*) filter (where verified)/nullif(count(*),0),1) as pct_complete
from public.turns_complete
group by participant_id, platform, conversation_id, topic_id
order by pct_complete asc, participant_id;


-- ----------------------------------------------------------------
-- E5. cqdi_inputs_v — ordered (learner_prompt, ai_response) pairs
-- built from the COMPLETE turns. Feeds the CQDI classifier pipeline.
-- ----------------------------------------------------------------
create or replace view public.cqdi_inputs_v as
-- Each learner prompt is paired with the NEXT ai turn in conversation order,
-- using a window function rather than an equijoin on turn_index + 1. The old
-- join silently produced NULL (or, worse, a mispairing) whenever indices were
-- not perfectly consecutive — e.g. a regenerated reply or a turn recovered
-- from a different capture source. Sequence position is what matters here,
-- not arithmetic on the index.
with v as (select * from public.turns_complete),
seq as (
  select
    participant_id, platform, topic_id, context, conversation_id,
    turn_index, role, text, char_len, model, reading_ms, compose_ms,
    ts, local_hour, local_dow, tz_offset_min,
    lead(role)      over w as next_role,
    lead(text)      over w as next_text,
    lead(char_len)  over w as next_char_len,
    lead(model)     over w as next_model,
    lead(turn_index) over w as next_turn_index,
    lead(ts)        over w as next_ts
  from v
  window w as (partition by participant_id, conversation_id order by turn_index)
)
select
  participant_id, platform, topic_id, context, conversation_id,
  turn_index        as learner_turn_index,
  text              as learner_prompt,
  char_len          as learner_char_len,
  reading_ms, compose_ms,
  local_hour, local_dow, tz_offset_min,
  next_text         as ai_response,
  next_char_len     as ai_char_len,
  next_model        as ai_model,
  next_turn_index   as ai_turn_index,
  ts as learner_ts, next_ts as ai_ts
from seq
where role = 'learner' and next_role = 'ai'
order by participant_id, conversation_id, turn_index;


-- ----------------------------------------------------------------
-- E6. topic_streams_v — the whole point of topics: one ordered stream
-- per (participant, topic) spanning every chat and every LLM.
-- ----------------------------------------------------------------
create or replace view public.topic_streams_v as
select
  tc.participant_id, tc.topic_id, tp.label as topic_label,
  coalesce(tp.is_preset, false) as topic_is_preset,
  tc.context,
  tc.platform, tc.conversation_id, tc.turn_index,
  tc.role, tc.text, tc.model, tc.ts
from public.turns_complete tc
left join public.topics tp on tp.id::text = tc.topic_id
where tc.topic_id is not null
order by tc.participant_id, tc.topic_id, tc.ts, tc.turn_index;


-- ----------------------------------------------------------------
-- E7. behavior_v — Tier 1/2 behavioural signals
-- ----------------------------------------------------------------
create or replace view public.behavior_v as
select
  participant_id, session_id, platform, conversation_id, topic_id, context, event_type,
  (payload->>'away_ms')::int      as away_ms,
  (payload->>'idle_ms')::int      as idle_ms,
  (payload->>'chars')::int        as copy_chars,
  (payload->>'hash_match')::bool  as copy_hash_match,
  ts, inserted_at
from public.events
where event_type in ('focus','idle','copy_from_ai','regenerate','edit_message','navigation')
order by participant_id, ts;


-- ----------------------------------------------------------------
-- E8. scrollback_v — which earlier turn a learner returned to
-- ----------------------------------------------------------------
create or replace view public.scrollback_v as
select
  participant_id, platform, conversation_id, topic_id,
  (payload->>'to_turn_ordinal')::int    as to_turn_ordinal,
  payload->>'to_turn_role'              as to_turn_role,
  (payload->>'from_newest_ordinal')::int as from_newest_ordinal,
  payload->>'event'                     as sb_event,
  (payload->>'dwell_ms')::int           as dwell_ms,
  ts, inserted_at
from public.events
where event_type = 'scrollback'
order by participant_id, conversation_id, ts;


-- ----------------------------------------------------------------
-- E9. attachments_v — attachment prompts + decisions (metadata)
-- ----------------------------------------------------------------
-- One row per attached FILE (not per event), with the extracted text where
-- the participant granted permission. Declined uploads still appear, with
-- content_logged = false and no text — the fact that a file was used is
-- research-relevant even when its contents are private.
create or replace view public.attachments_v as
select
  e.participant_id, e.platform, e.conversation_id, e.topic_id,
  (e.payload->>'logged')::bool                    as content_logged,
  e.payload->>'reason'                            as reason,
  coalesce(it.item->>'name', im.item->>'name')    as file_name,
  coalesce(it.item->>'kind', im.item->>'kind')    as kind,
  coalesce(it.item->>'content_type', im.item->>'content_type') as content_type,
  nullif(coalesce(it.item->>'size', im.item->>'size'), '')::bigint as size_bytes,
  it.item->>'text'                                as extracted_text,
  (it.item->>'text_truncated')::bool              as text_truncated,
  nullif(it.item->>'text_full_len','')::int       as text_full_len,
  -- v1.2.0: the stored binary. storage_path resolves inside the
  -- `attachments` bucket; null with a storage_error explains why a file is
  -- absent, so a missing attachment is never merely mysterious.
  it.item->>'storage_path'                        as storage_path,
  it.item->>'sha256'                              as sha256,
  nullif(it.item->>'stored_bytes','')::bigint     as stored_bytes,
  it.item->>'storage_error'                       as storage_error,
  (it.item->>'storage_path') is not null          as has_stored_file,
  e.ts, e.local_hour, e.inserted_at
from public.events e
left join lateral jsonb_array_elements(
  case when jsonb_typeof(e.payload->'items') = 'array'
       then e.payload->'items' else '[]'::jsonb end) as it(item) on true
left join lateral jsonb_array_elements(
  -- `is distinct from` because jsonb_typeof(NULL) is NULL, and NULL <> 'array'
  -- evaluates to NULL rather than true, which silently dropped the metadata
  -- of every declined attachment.
  case when jsonb_typeof(e.payload->'items_meta') = 'array'
        and jsonb_typeof(e.payload->'items') is distinct from 'array'
       then e.payload->'items_meta' else '[]'::jsonb end) as im(item) on true
where e.event_type = 'attachment'
order by e.participant_id, e.ts;


-- ----------------------------------------------------------------
-- E10. conversations_v / participants_v — summaries
-- ----------------------------------------------------------------
create or replace view public.conversations_v as
select
  participant_id, platform, conversation_id, topic_id, context,
  count(*)                                 as total_turns,
  count(*) filter (where role='learner')   as learner_turns,
  count(*) filter (where role='ai')        as ai_turns,
  round(avg(reading_ms) filter (where role='learner'))::int as avg_reading_ms,
  round(avg(compose_ms) filter (where role='learner'))::int as avg_compose_ms,
  to_timestamp(min(ts)/1000.0)             as started_at,
  to_timestamp(max(ts)/1000.0)             as ended_at,
  round((max(ts)-min(ts))/60000.0,1)       as duration_min
from public.turns_complete
group by participant_id, platform, conversation_id, topic_id, context
order by participant_id, min(ts);

create or replace view public.participants_v as
select
  e.participant_id, e.study_id, e.consent_version,
  count(distinct e.conversation_id)                                as conversations,
  count(distinct e.topic_id)                                       as topics,
  count(distinct e.session_id)                                     as sessions,
  count(*) filter (where e.event_type='turn' and e.payload->>'role'='learner') as learner_turns,
  count(*) filter (where e.event_type='turn' and e.payload->>'role'='ai')      as ai_turns,
  count(*) filter (where e.event_type='copy_from_ai')             as copy_from_ai_events,
  count(*) filter (where e.event_type='scrollback')               as scrollback_events,
  array_agg(distinct e.platform) filter (where e.platform is not null) as platforms_used,
  to_timestamp(min(e.ts)/1000.0)                                  as first_seen,
  to_timestamp(max(e.ts)/1000.0)                                  as last_seen
from public.events e
group by e.participant_id, e.study_id, e.consent_version
order by min(e.ts);


-- ----------------------------------------------------------------
-- E11. heartbeat_v / cohort_health_v — OPERATIONAL MONITORING
-- The clients report in periodically with buffer depth and error state.
-- Over a five-month, 200-participant deployment this is what turns a
-- silently broken client into something you can see and fix in a day
-- instead of discovering it when the study is over.
-- ----------------------------------------------------------------
create or replace view public.heartbeat_v as
select
  participant_id, client_version,
  to_timestamp(ts/1000.0)                        as beat_at,
  (payload->>'pending_buffer')::int              as pending_buffer,
  (payload->>'sent_total')::int                  as sent_total,
  (payload->>'consecutive_failures')::int        as consecutive_failures,
  (payload->>'dropped_local')::int               as dropped_local,
  (payload->>'poison_rows')::int                 as poison_rows,
  payload->>'last_error'                         as last_error,
  (payload->>'paused')::bool                     as paused
from public.events
where event_type = 'heartbeat'
order by participant_id, ts desc;

create or replace view public.cohort_health_v as
with last_beat as (
  select distinct on (participant_id)
    participant_id, beat_at, pending_buffer, consecutive_failures,
    dropped_local, poison_rows, last_error, paused, client_version
  from public.heartbeat_v
  order by participant_id, beat_at desc
),
last_turn as (
  select participant_id, max(to_timestamp(ts/1000.0)) as last_turn_at, count(*) as turns
  from public.turns_complete group by participant_id
)
select
  coalesce(b.participant_id, t.participant_id)          as participant_id,
  b.client_version,
  t.turns,
  t.last_turn_at,
  b.beat_at                                             as last_heartbeat,
  b.pending_buffer,
  b.consecutive_failures,
  b.dropped_local,
  b.poison_rows,
  b.last_error,
  b.paused,
  case
    when b.beat_at is null                              then 'no_heartbeat'
    when b.beat_at < now() - interval '3 days'          then 'silent'
    when coalesce(b.dropped_local,0) > 0                then 'data_dropped'
    when coalesce(b.consecutive_failures,0) >= 3        then 'upload_failing'
    when coalesce(b.pending_buffer,0) > 5000            then 'backlog'
    when b.last_error = 'signed_out'                    then 'signed_out'
    when b.paused                                       then 'paused'
    else 'ok'
  end                                                   as status
from last_beat b
full outer join last_turn t on t.participant_id = b.participant_id
order by
  case
    when b.beat_at is null then 0
    when coalesce(b.dropped_local,0) > 0 then 1
    when coalesce(b.consecutive_failures,0) >= 3 then 2
    else 9
  end,
  b.beat_at nulls first;


-- ----------------------------------------------------------------
-- E12. time_of_day_v — engagement by local clock time
-- Uses the participant's own local hour, not UTC, so a 2am session in one
-- timezone is not averaged together with an afternoon one in another.
-- ----------------------------------------------------------------
create or replace view public.time_of_day_v as
select
  participant_id, topic_id, platform,
  local_hour,
  local_dow,
  count(*) filter (where role='learner')  as learner_turns,
  count(*)                                as turns,
  round(avg(char_len))::int               as avg_chars,
  round(avg(compose_ms) filter (where role='learner'))::int as avg_compose_ms
from public.turns_complete
where local_hour is not null
group by participant_id, topic_id, platform, local_hour, local_dow
order by participant_id, local_dow, local_hour;


-- ================================================================
-- E2. IST REPORTING  (v1.3.0)
-- Every raw timestamp stays exactly as it was: `ts` is UTC epoch ms and is
-- the true ordering key, and `inserted_at` is timestamptz. Nothing about
-- storage changes — changing it would break ordering across a cohort in
-- more than one timezone.
--
-- What is added is a READABLE layer on top. Postgres stores timestamptz in
-- UTC and converts on display, so `at time zone 'Asia/Kolkata'` gives the
-- real local wall clock including any future rule changes, which a fixed
-- +5:30 offset would not.
--
-- Note the difference between these two, because they answer different
-- questions:
--   ist_*        — the researcher's clock (IST), for reading and reporting.
--   local_hour   — the PARTICIPANT's own clock, for time-of-day analysis.
-- For a cohort in India they agree. Use local_hour for "do students work
-- late at night", and the ist_ columns for "what happened on Tuesday".
-- ================================================================

-- Turn one UTC epoch-millisecond value into IST.
create or replace function public.ist(ms bigint)
returns timestamp
language sql immutable as $$
  select (to_timestamp($1 / 1000.0) at time zone 'Asia/Kolkata')
$$;

-- "12 Aug 2026, 09:04 PM" — unambiguous to read, no timezone arithmetic.
create or replace function public.ist_pretty(ms bigint)
returns text
language sql immutable as $$
  select to_char(public.ist($1), 'DD Mon YYYY, HH12:MI AM')
$$;

drop view if exists public.turns_ist   cascade;
drop view if exists public.events_ist  cascade;
drop view if exists public.daily_ist   cascade;

-- The primary dataset, with readable IST timestamps alongside the raw ones.
create or replace view public.turns_ist as
select
  participant_id, platform, topic_id, context, conversation_id,
  turn_index, role, model, char_len, verified, source,
  public.ist_pretty(ts)                       as when_ist,
  public.ist(ts)                              as ts_ist,
  to_char(public.ist(ts), 'YYYY-MM-DD')       as date_ist,
  to_char(public.ist(ts), 'Day')              as weekday_ist,
  to_char(public.ist(ts), 'HH24:MI')          as time_ist,
  local_hour, local_dow,                       -- participant's own clock
  text, ts
from public.turns_complete;

-- Every event type, same treatment. Useful for reading the raw log.
create or replace view public.events_ist as
select
  participant_id, platform, topic_id, context, conversation_id, event_type,
  public.ist_pretty(ts)                       as when_ist,
  public.ist(ts)                              as ts_ist,
  to_char(public.ist(ts), 'YYYY-MM-DD')       as date_ist,
  to_char(public.ist(ts), 'HH24:MI:SS')       as time_ist,
  (inserted_at at time zone 'Asia/Kolkata')   as received_ist,
  client_version, consent_version, payload, ts
from public.events;

-- One row per participant per IST day: the shape most reports want.
create or replace view public.daily_ist as
select
  participant_id,
  to_char(public.ist(ts), 'YYYY-MM-DD')                     as date_ist,
  trim(to_char(public.ist(ts), 'Day'))                      as weekday_ist,
  count(*) filter (where role = 'learner')                  as prompts,
  count(*) filter (where role = 'ai')                       as ai_replies,
  count(distinct conversation_id)                           as conversations,
  count(distinct topic_id)                                  as topics,
  min(to_char(public.ist(ts), 'HH24:MI'))                   as first_activity_ist,
  max(to_char(public.ist(ts), 'HH24:MI'))                   as last_activity_ist
from public.turns_complete
group by participant_id, 2, 3
order by participant_id, 2;


-- ================================================================
-- F. MONITORING QUERIES (run individually as needed)
-- ================================================================
/*
-- F0. COHORT HEALTH — run this weekly during the study:
select * from public.cohort_health_v where status <> 'ok';

-- F1. Health + completeness after a self-test:
select * from public.capture_quality;
select * from public.completeness_audit order by pct_complete asc limit 20;

-- F2. Any conversation NOT fully network-complete (investigate before analysis):
select * from public.completeness_audit where has_dom_only order by pct_complete asc;

-- F3. A participant's full topic stream (across chats + LLMs):
select role, platform, left(text,120) as text
from public.topic_streams_v
where participant_id = 'PARTICIPANT_UUID' and topic_id = 'TOPIC_UUID'
order by ts;

-- F4. CQDI classifier input for one conversation:
select learner_turn_index, learner_prompt, ai_response
from public.cqdi_inputs_v
where conversation_id = 'CONVERSATION_ID_HERE'
order by learner_turn_index;

-- F5. Scroll-back targets:
select * from public.scrollback_v where participant_id = 'PARTICIPANT_UUID';

-- F6. Withdrawal / deletion (researcher, via dashboard):
-- delete from public.events where participant_id = 'PARTICIPANT_UUID';
-- delete from public.topics where user_id = 'PARTICIPANT_UUID';
--   NB: only participant rows. Preset topics have user_id null and are
--   untouched by the line above, which is the intended behaviour.

-- F7. ADMIN: the preset topic list as participants currently see it:
select label, study_id, sort_order, active, created_at
from public.topics where is_preset order by sort_order nulls last, label;

-- F8. Context uptake — has every logged chat got a context, and what is
-- the mix? A rising null count means the prompt is being confirmed
-- without one, which should be impossible while REQUIRE_CONTEXT is true.
select coalesce(context,'(none)') as context,
       count(distinct conversation_id) as conversations,
       count(*)                        as turns
from public.turns_complete
group by 1 order by 2 desc;

-- F8b. Attachment capture health. `stored` should track `granted`; a
-- storage_error column full of values means uploads are failing, and the
-- specific value says why (too_large / type_not_allowed / http_403 / …).
select coalesce(storage_error,'(stored ok)') as outcome, count(*)
from public.attachments_v where content_logged group by 1 order by 2 desc;

-- F8c. Every stored file, newest first, with its bucket path. Download with
-- the service_role key or a signed URL:
--   supabase storage download attachments/<storage_path>
select participant_id, file_name, content_type, size_bytes, storage_path, sha256, inserted_at
from public.attachments_v where has_stored_file order by inserted_at desc;

-- F7b. Readable recent activity, IST:
select participant_id, when_ist, platform, role, left(text, 60) as text
from public.turns_ist order by ts desc limit 20;

-- F7c. Per-day summary in IST:
select * from public.daily_ist order by date_ist desc limit 14;

-- F7d. ADMIN: what each cohort actually sees.
select s.id as study, s.label,
       (select count(*) from public.topics t
         where t.is_preset and t.active and (t.study_id = s.id or t.study_id is null)) as topics_visible,
       (select count(*) from public.contexts c
         where c.active and (c.study_id = s.id or c.study_id is null))                 as contexts_visible,
       (select count(distinct e.participant_id) from public.events e
         where e.study_id = s.id)                                                      as participants
from public.studies s where s.active order by s.id;

-- F7e. Rows stamped with a cohort that does not exist — should always be
-- empty. A non-empty result means a participant signed in with a study id
-- that was later deleted, or predates cohort validation.
select e.study_id, count(*) from public.events e
left join public.studies s on s.id = e.study_id
where s.id is null group by 1;

-- F7d. ADMIN: cohorts, and how much data each has produced:
select s.id, s.label, s.active,
       count(distinct e.participant_id) as participants,
       count(*) filter (where e.event_type = 'turn') as turns
from public.studies s
left join public.events e on e.study_id = s.id
group by s.id, s.label, s.active order by s.id;

-- F7e. Rows stamped with a study id that is NOT a defined cohort. Should
-- always be empty: a non-empty result means a client bypassed sign-in
-- validation, or a cohort was deleted after data was recorded against it.
select study_id, count(*) from public.events e
where study_id is not null
  and not exists (select 1 from public.studies s where s.id = e.study_id)
group by 1;

-- F8d. ADMIN: the context list as participants currently see it:
select id, label, sort_order, active from public.contexts
order by sort_order nulls last, id;

-- F8e. Contexts in USE vs contexts DEFINED. A value in events.context that
-- is not in the contexts table means a client is running an older list, or
-- an id was changed after data had been recorded against it.
select e.context, count(*) as turns,
       (c.id is not null) as still_defined,
       coalesce(c.label, '(retired or unknown)') as label
from public.turns_complete e
left join public.contexts c on c.id = e.context
where e.context is not null
group by e.context, c.id, c.label
order by turns desc;

-- F9. Topic x context crosstab — how each topic is actually being studied:
select coalesce(topic_label,'(unknown)') as topic,
       coalesce(context,'(none)')        as context,
       count(*) as turns
from public.topic_streams_v
group by 1,2 order by 1,3 desc;
*/
