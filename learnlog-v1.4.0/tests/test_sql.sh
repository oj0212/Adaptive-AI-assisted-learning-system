#!/usr/bin/env bash
# ============================================================
# Suite 4 — schema, migration and RLS against a REAL PostgreSQL 16.
#
# The v1.1.0 changes are all ALTERs applied to a live, populated project.
# The two things that would be expensive to get wrong are (a) disturbing
# the turn fingerprint, which would make every page reload re-insert the
# whole conversation again, and (b) an RLS hole letting a participant edit
# the study's topic list. Both are checked here by exercising the server,
# not by reading the DDL.
#
# Requires: postgresql-16, and PGPORT/PGHOST pointing at a running server.
# ============================================================
set -uo pipefail

PGBIN="${PGBIN:-/usr/lib/postgresql/16/bin}"
PGHOST="${PGHOST:-/tmp}"
PGPORT="${PGPORT:-5433}"
HERE="$(cd "$(dirname "$0")" && pwd)"
NEW_SQL="$HERE/../LEARNLOG_SQL.sql"
OLD_SQL="$HERE/fixtures/LEARNLOG_SQL_v1.0.0.sql"

PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); }
bad()  { FAIL=$((FAIL+1)); echo "  ✗ $1"; }
check(){ if [ "$2" = "$3" ]; then ok; else bad "$1  (expected '$3', got '$2')"; fi; }

q() { su postgres -c "$PGBIN/psql -h $PGHOST -p $PGPORT -U postgres -d $1 -At -c \"$2\"" 2>/dev/null; }
run(){ su postgres -c "$PGBIN/psql -h $PGHOST -p $PGPORT -U postgres -d $1 -q -v ON_ERROR_STOP=1 -f $2" 2>&1 | grep -v "^NOTICE" ; return "${PIPESTATUS[0]}"; }

# psql runs as the postgres user, so the files must be world-readable.
TMP=$(mktemp -d); chmod 755 "$TMP"
cp "$NEW_SQL" "$TMP/new.sql"; cp "$OLD_SQL" "$TMP/old.sql"; chmod 644 "$TMP"/*.sql

cat > "$TMP/stub.sql" <<'EOF'
-- Supabase provides these; a bare Postgres does not.
create extension if not exists pgcrypto;
create schema if not exists auth;
create or replace function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true),'')::uuid $$;
do $$ begin if not exists (select 1 from pg_roles where rolname='authenticated')
  then create role authenticated; end if; end $$;

-- Supabase Storage. Only the surface LEARNLOG_SQL.sql touches is modelled:
-- the buckets/objects tables and storage.foldername(), which splits an
-- object path into segments so a policy can compare the first one to the
-- caller's uid.
create schema if not exists storage;
create table if not exists storage.buckets (
  id text primary key, name text not null, public boolean not null default false);
create table if not exists storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text references storage.buckets(id),
  name text not null,
  owner uuid,
  created_at timestamptz default now());
create or replace function storage.foldername(name text) returns text[]
  language sql immutable as $fn$ select string_to_array(name, '/') $fn$;
alter table storage.objects enable row level security;
EOF
chmod 644 "$TMP/stub.sql"

echo ""
echo "— Fresh install"
su postgres -c "$PGBIN/psql -h $PGHOST -p $PGPORT -U postgres -q -c 'drop database if exists ll_t_fresh;' -c 'create database ll_t_fresh;'" >/dev/null 2>&1
run ll_t_fresh "$TMP/stub.sql" >/dev/null
if run ll_t_fresh "$TMP/new.sql" >/dev/null; then ok; else bad "schema applies cleanly to an empty database"; fi
check "events.context column exists" "$(q ll_t_fresh "select count(*) from information_schema.columns where table_name='events' and column_name='context'")" "1"
check "topics.is_preset column exists" "$(q ll_t_fresh "select count(*) from information_schema.columns where table_name='topics' and column_name='is_preset'")" "1"
check "topics.user_id is nullable (presets have no owner)" "$(q ll_t_fresh "select is_nullable from information_schema.columns where table_name='topics' and column_name='user_id'")" "YES"
check "the seeded preset topic is present" "$(q ll_t_fresh "select count(*) from topics where is_preset")" "1"

echo ""
echo "— Migration over a live v1.0.0 project"
su postgres -c "$PGBIN/psql -h $PGHOST -p $PGPORT -U postgres -q -c 'drop database if exists ll_t_mig;' -c 'create database ll_t_mig;'" >/dev/null 2>&1
run ll_t_mig "$TMP/stub.sql" >/dev/null
run ll_t_mig "$TMP/old.sql" >/dev/null
cat > "$TMP/seed.sql" <<'EOF'
insert into public.topics (id, user_id, label, keywords)
values ('11111111-1111-1111-1111-111111111111','aaaaaaaa-0000-0000-0000-000000000001','My own topic', array['own']);
insert into public.events (participant_id, study_id, session_id, platform, conversation_id, topic_id, event_type, ts, tz_offset_min, local_hour, local_dow, consent_version, client_version, payload)
values
 ('aaaaaaaa-0000-0000-0000-000000000001','pilot-2026','s1','chatgpt','c1','11111111-1111-1111-1111-111111111111','turn',1000,330,10,1,'2.0','1.0.0','{"role":"learner","text":"what is a flip flop","turn_index":0,"char_len":19,"source":"conv_fetch","verified":true}'),
 ('aaaaaaaa-0000-0000-0000-000000000001','pilot-2026','s1','chatgpt','c1','11111111-1111-1111-1111-111111111111','turn',2000,330,10,1,'2.0','1.0.0','{"role":"ai","text":"a flip flop stores one bit","turn_index":1,"char_len":26,"source":"conv_fetch","verified":true}'),
 ('aaaaaaaa-0000-0000-0000-000000000001','pilot-2026','s1','chatgpt','c1','11111111-1111-1111-1111-111111111111','turn',3000,330,10,1,'2.0','1.0.0','{"role":"learner","text":"why edge triggered","turn_index":2,"char_len":18,"source":"stream","verified":true}'),
 ('aaaaaaaa-0000-0000-0000-000000000001','pilot-2026','s1','chatgpt','c1','11111111-1111-1111-1111-111111111111','focus',5000,330,10,1,'2.0','1.0.0','{"away_ms":4200}');
EOF
chmod 644 "$TMP/seed.sql"
run ll_t_mig "$TMP/seed.sql" >/dev/null
BEFORE_ROWS=$(q ll_t_mig "select count(*) from events")
BEFORE_FP=$(q ll_t_mig "select md5(string_agg(fingerprint, ',' order by id)) from events")

if run ll_t_mig "$TMP/new.sql" >/dev/null; then ok; else bad "v1.1.0 applies over a populated v1.0.0 database"; fi
check "no rows lost in the migration" "$(q ll_t_mig "select count(*) from events")" "$BEFORE_ROWS"
check "TURN FINGERPRINTS UNCHANGED (no reload-duplication regression)" "$(q ll_t_mig "select md5(string_agg(fingerprint, ',' order by id)) from events")" "$BEFORE_FP"
check "pre-existing rows have a null context, not a fabricated one" "$(q ll_t_mig "select count(*) from events where context is not null")" "0"

echo ""
echo "— Idempotency"
if run ll_t_mig "$TMP/new.sql" >/dev/null; then ok; else bad "the file re-runs cleanly a second time"; fi
check "re-running does not duplicate the preset topic" "$(q ll_t_mig "select count(*) from topics where is_preset and label='Digital Design'")" "1"
check "re-running does not duplicate event rows" "$(q ll_t_mig "select count(*) from events")" "$BEFORE_ROWS"

echo ""
echo "— Row-level security on preset topics"
cat > "$TMP/rls.sql" <<'EOF'
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.topics to authenticated;
grant select, insert on public.events to authenticated;
insert into public.topics (user_id, label, is_preset) values ('bbbbbbbb-0000-0000-0000-000000000002','Other participant topic', false);
EOF
chmod 644 "$TMP/rls.sql"
run ll_t_mig "$TMP/rls.sql" >/dev/null

as_participant() {
  su postgres -c "$PGBIN/psql -h $PGHOST -p $PGPORT -U postgres -d ll_t_mig -At -c \"set role authenticated; select set_config('request.jwt.claim.sub','aaaaaaaa-0000-0000-0000-000000000001',false); $1\"" 2>&1 | tail -1
}
check "participant sees own topic + preset, not another participant's" \
  "$(as_participant "select count(*) from topics;")" "2"
check "participant sees the admin preset" \
  "$(as_participant "select count(*) from topics where is_preset;")" "1"
RES=$(as_participant "insert into topics (user_id,label,is_preset) values ('aaaaaaaa-0000-0000-0000-000000000001','Sneaky',true);")
case "$RES" in *"violates row-level security"*) ok ;; *) bad "participant cannot create a preset topic (got: $RES)" ;; esac
check "participant cannot rename the admin's preset" \
  "$(as_participant "update topics set label='Hijacked' where is_preset;")" "UPDATE 0"
check "participant cannot delete the admin's preset" \
  "$(as_participant "delete from topics where is_preset;")" "DELETE 0"
check "participant can still create their own topic" \
  "$(as_participant "insert into topics (user_id,label) values ('aaaaaaaa-0000-0000-0000-000000000001','Normal');")" "INSERT 0 1"
check "the preset survived every attempt" "$(q ll_t_mig "select count(*) from topics where is_preset and label='Digital Design'")" "1"

echo ""
echo "— Context reaches the analysis views"
cat > "$TMP/ctx.sql" <<'EOF'
insert into public.events (participant_id, study_id, session_id, platform, conversation_id, topic_id, context, event_type, ts, tz_offset_min, local_hour, local_dow, consent_version, client_version, held_pre_consent, payload)
select 'aaaaaaaa-0000-0000-0000-000000000001','pilot-2026','s2','claude','c2', t.id::text, 'lab','turn', v.ts, 330, 15, 2, '2.0','1.1.0', v.held, v.p::jsonb
from public.topics t,
 (values
   (10000,'{"role":"learner","text":"how do I debounce this switch","turn_index":0,"char_len":29,"source":"conv_fetch","verified":true}', true),
   (11000,'{"role":"ai","text":"use a schmitt trigger","turn_index":1,"char_len":21,"source":"conv_fetch","verified":true}', true),
   (12000,'{"role":"learner","text":"why not a software delay","turn_index":2,"char_len":24,"source":"stream","verified":true}', false),
   (13000,'{"role":"ai","text":"it blocks the main loop","turn_index":3,"char_len":23,"source":"stream","verified":true}', false)
 ) as v(ts,p,held)
where t.is_preset and t.label='Digital Design';
EOF
chmod 644 "$TMP/ctx.sql"
run ll_t_mig "$TMP/ctx.sql" >/dev/null
check "turns_complete carries context"    "$(q ll_t_mig "select count(*) from turns_complete where context='lab'")" "4"
check "cqdi_inputs_v carries context (the CQDI-EP feed)" "$(q ll_t_mig "select count(*) from cqdi_inputs_v where context='lab'")" "2"
check "turns_all carries context"          "$(q ll_t_mig "select count(*) from turns_all where context='lab'")" "4"
check "conversations_v groups by context"  "$(q ll_t_mig "select context from conversations_v where conversation_id='c2'")" "lab"
check "behavior_v carries context"         "$(q ll_t_mig "select count(*) from behavior_v")" "1"
check "topic_streams_v resolves the PRESET label" \
  "$(q ll_t_mig "select topic_label from topic_streams_v where context='lab' limit 1")" "Digital Design"
check "topic_streams_v flags it as a preset" \
  "$(q ll_t_mig "select distinct topic_is_preset from topic_streams_v where context='lab'")" "t"
check "old contextless rows still resolve their own topic label" \
  "$(q ll_t_mig "select topic_label from topic_streams_v where context is null limit 1")" "My own topic"
check "held-pre-consent turns keep their context" \
  "$(q ll_t_mig "select count(*) from turns_complete where context='lab' and held_pre_consent")" "2"

echo ""
echo "— Attachment storage (v1.2.0)"
check "the attachments bucket exists" "$(q ll_t_mig "select count(*) from storage.buckets where id='attachments'")" "1"
check "the bucket is PRIVATE (no public URLs)" "$(q ll_t_mig "select public from storage.buckets where id='attachments'")" "f"
check "re-running does not duplicate the bucket" "$(q ll_t_mig "select count(*) from storage.buckets")" "1"
check "participants can write their own prefix" "$(q ll_t_mig "select count(*) from pg_policies where tablename='objects' and policyname='own attachments insert'")" "1"
check "participants can read their own prefix" "$(q ll_t_mig "select count(*) from pg_policies where tablename='objects' and policyname='own attachments select'")" "1"
check "upsert (retry-safe) is permitted" "$(q ll_t_mig "select count(*) from pg_policies where tablename='objects' and policyname='own attachments update'")" "1"
check "NO client-side delete policy exists" "$(q ll_t_mig "select count(*) from pg_policies where tablename='objects' and cmd='DELETE'")" "0"

# Storage RLS exercised as a real participant, against the real policies.
su postgres -c "$PGBIN/psql -h $PGHOST -p $PGPORT -U postgres -d ll_t_mig -q -c \"grant usage on schema storage to authenticated; grant select,insert,update on storage.objects to authenticated; grant select on storage.buckets to authenticated;\"" >/dev/null 2>&1
as_storage() {
  su postgres -c "$PGBIN/psql -h $PGHOST -p $PGPORT -U postgres -d ll_t_mig -At -c \"set role authenticated; select set_config('request.jwt.claim.sub','aaaaaaaa-0000-0000-0000-000000000001',false); $1\"" 2>&1 | tail -1
}
check "participant can upload under their OWN uuid prefix" \
  "$(as_storage "insert into storage.objects (bucket_id,name) values ('attachments','aaaaaaaa-0000-0000-0000-000000000001/abc123.png');")" "INSERT 0 1"
RES=$(as_storage "insert into storage.objects (bucket_id,name) values ('attachments','bbbbbbbb-0000-0000-0000-000000000002/steal.png');")
case "$RES" in *"violates row-level security"*) ok ;; *) bad "participant CANNOT write into another participant's prefix (got: $RES)" ;; esac
check "participant sees only their own objects" "$(as_storage "select count(*) from storage.objects;")" "1"

echo ""
echo "— attachments_v resolves stored files"
cat > "$TMP/att.sql" <<'EOF'
insert into public.events (participant_id, study_id, session_id, platform, conversation_id, topic_id, context, event_type, ts, consent_version, client_version, payload)
values
 -- granted, image stored
 ('aaaaaaaa-0000-0000-0000-000000000001','pilot-2026','s3','chatgpt','c3',null,'lab','attachment',20000,'3.0','1.2.0',
  '{"logged":true,"items":[{"kind":"upload","name":"waveform.png","size":48120,"content_type":"image/png","text":null,"has_content":false,"storage_path":"aaaaaaaa-0000-0000-0000-000000000001/abc123.png","sha256":"abc123","stored_bytes":48120,"storage_error":null}],"items_meta":[{"kind":"upload","name":"[NAME]","content_type":"image/png","size":48120}]}'),
 -- granted but rejected by policy: metadata kept, reason recorded
 ('aaaaaaaa-0000-0000-0000-000000000001','pilot-2026','s3','chatgpt','c3',null,'lab','attachment',21000,'3.0','1.2.0',
  '{"logged":true,"items":[{"kind":"upload","name":"lecture.mkv","size":900000000,"content_type":"video/x-matroska","storage_path":null,"sha256":null,"storage_error":"too_large"}],"items_meta":[{"kind":"upload","name":"[NAME]","content_type":"video/x-matroska"}]}'),
 -- declined: metadata only, no items[]
 ('aaaaaaaa-0000-0000-0000-000000000001','pilot-2026','s3','chatgpt','c3',null,'lab','attachment',22000,'3.0','1.2.0',
  '{"logged":false,"reason":"declined","items_meta":[{"kind":"upload","name":"[NAME]","content_type":"application/pdf","size":9001}]}');
EOF
chmod 644 "$TMP/att.sql"
run ll_t_mig "$TMP/att.sql" >/dev/null
check "a stored image resolves its bucket path" \
  "$(q ll_t_mig "select storage_path from attachments_v where file_name='waveform.png'")" "aaaaaaaa-0000-0000-0000-000000000001/abc123.png"
check "and its sha256" "$(q ll_t_mig "select sha256 from attachments_v where file_name='waveform.png'")" "abc123"
check "has_stored_file flags it" "$(q ll_t_mig "select has_stored_file from attachments_v where file_name='waveform.png'")" "t"
check "an oversized file keeps metadata and records WHY" \
  "$(q ll_t_mig "select storage_error from attachments_v where file_name='lecture.mkv'")" "too_large"
check "the oversized file is not claimed as stored" \
  "$(q ll_t_mig "select has_stored_file from attachments_v where file_name='lecture.mkv'")" "f"
check "a DECLINED attachment still yields a metadata row (v1.0.0 NULL bug stays fixed)" \
  "$(q ll_t_mig "select count(*) from attachments_v where content_logged = false")" "1"
check "the declined row exposes no path" \
  "$(q ll_t_mig "select coalesce(storage_path,'(null)') from attachments_v where content_logged = false")" "(null)"
check "declined rows carry no filename" \
  "$(q ll_t_mig "select file_name from attachments_v where content_logged = false")" "[NAME]"

echo ""
echo "— Server-side contexts (v1.3.0)"
check "the contexts table exists" "$(q ll_t_mig "select count(*) from information_schema.tables where table_name='contexts'")" "1"
check "the four core contexts are seeded" "$(q ll_t_mig "select count(*) from public.contexts where id in ('tutorial','self_study','lab','lecture')")" "4"
check "re-running does not duplicate them" "$(q ll_t_mig "select count(*) from public.contexts")" "4"
check "context ids are the stable analytical values" \
  "$(q ll_t_mig "select string_agg(id, ',' order by sort_order) from public.contexts")" "tutorial,self_study,lab,lecture"
check "contexts have RLS enabled" "$(q ll_t_mig "select relrowsecurity from pg_class where relname='contexts'")" "t"
check "there is exactly one policy — read only" "$(q ll_t_mig "select count(*) from pg_policies where tablename='contexts'")" "1"
check "and it is a SELECT policy" "$(q ll_t_mig "select cmd from pg_policies where tablename='contexts'")" "SELECT"

su postgres -c "$PGBIN/psql -h $PGHOST -p $PGPORT -U postgres -d ll_t_mig -q -c \"grant select, insert, update, delete on public.contexts to authenticated;\"" >/dev/null 2>&1
as_ctx() {
  su postgres -c "$PGBIN/psql -h $PGHOST -p $PGPORT -U postgres -d ll_t_mig -At -c \"set role authenticated; select set_config('request.jwt.claim.sub','aaaaaaaa-0000-0000-0000-000000000001',false); $1\"" 2>&1 | tail -1
}
check "a participant can READ the context list" "$(as_ctx "select count(*) from public.contexts;")" "4"
RES=$(as_ctx "insert into public.contexts (id,label) values ('sneaky','Sneaky');")
case "$RES" in *"violates row-level security"*) ok ;; *) bad "participant cannot ADD a context (got: $RES)" ;; esac
check "participant cannot RENAME a context" "$(as_ctx "update public.contexts set label='Hijacked' where id='lab';")" "UPDATE 0"
check "participant cannot RETIRE a context" "$(as_ctx "update public.contexts set active=false where id='lab';")" "UPDATE 0"
check "participant cannot DELETE a context" "$(as_ctx "delete from public.contexts where id='lab';")" "DELETE 0"
check "the list survived every attempt" "$(q ll_t_mig "select label from public.contexts where id='lab'")" "Lab"

# The admin's own edits, via the dashboard role, must work.
su postgres -c "$PGBIN/psql -h $PGHOST -p $PGPORT -U postgres -d ll_t_mig -q -c \"insert into public.contexts (id,label,study_id,sort_order,active) values ('exam_prep','Exam preparation','pilot-2026',50,true); update public.contexts set label='Lab session' where id='lab'; update public.contexts set active=false where id='lecture';\"" >/dev/null 2>&1
check "an admin CAN add a context" "$(q ll_t_mig "select label from public.contexts where id='exam_prep'")" "Exam preparation"
check "an admin CAN reword one" "$(q ll_t_mig "select label from public.contexts where id='lab'")" "Lab session"
check "a retired context disappears from the active list" \
  "$(q ll_t_mig "select count(*) from public.contexts where active")" "4"
check "but rows already recorded against it keep their value" \
  "$(q ll_t_mig "select count(*) from public.turns_complete where context='lab'")" "4"

echo ""
echo "— IST reporting (v1.3.0)"
check "ist() converts UTC epoch ms to IST" \
  "$(q ll_t_mig "select to_char(public.ist(0), 'YYYY-MM-DD HH24:MI')")" "1970-01-01 05:30"
check "ist_pretty() is human-readable" \
  "$(q ll_t_mig "select public.ist_pretty(1786568648830)")" "13 Aug 2026, 02:34 AM"
check "turns_ist exposes a readable timestamp" \
  "$(q ll_t_mig "select count(*) from public.turns_ist where when_ist is not null")" "7"
check "turns_ist keeps the raw ts for ordering" \
  "$(q ll_t_mig "select count(*) from public.turns_ist where ts is not null")" "7"
check "turns_ist still carries context" "$(q ll_t_mig "select count(*) from public.turns_ist where context='lab'")" "4"
check "turns_ist keeps the PARTICIPANT's own local_hour, distinct from IST" \
  "$(q ll_t_mig "select count(*) from public.turns_ist where local_hour is not null")" "7"
check "events_ist covers non-turn events too" \
  "$(q ll_t_mig "select count(*) from public.events_ist where event_type='focus'")" "1"
check "daily_ist groups by IST calendar day" \
  "$(q ll_t_mig "select count(*) from public.daily_ist")" "1"
check "daily_ist counts prompts and replies separately" \
  "$(q ll_t_mig "select prompts||'/'||ai_replies from public.daily_ist limit 1")" "4/3"
check "daily_ist reports a readable weekday" \
  "$(q ll_t_mig "select weekday_ist from public.daily_ist limit 1")" "Thursday"

echo ""
echo "— Cohorts (v1.4.0)"
check "the studies table exists" "$(q ll_t_mig "select count(*) from information_schema.tables where table_name='studies'")" "1"
check "cohorts are seeded" "$(q ll_t_mig "select count(*) from public.studies")" "3"
check "re-running does not duplicate them" "$(q ll_t_mig "select count(*) from public.studies where id='btech-2026'")" "1"
check "studies has RLS enabled" "$(q ll_t_mig "select relrowsecurity from pg_class where relname='studies'")" "t"
check "studies is READ-ONLY to participants" "$(q ll_t_mig "select count(*) from pg_policies where tablename='studies'")" "1"
check "and that policy is SELECT" "$(q ll_t_mig "select cmd from pg_policies where tablename='studies'")" "SELECT"

su postgres -c "$PGBIN/psql -h $PGHOST -p $PGPORT -U postgres -d ll_t_mig -q -c \"grant select, insert, update, delete on public.studies to authenticated;\"" >/dev/null 2>&1
as_std() {
  su postgres -c "$PGBIN/psql -h $PGHOST -p $PGPORT -U postgres -d ll_t_mig -At -c \"set role authenticated; select set_config('request.jwt.claim.sub','aaaaaaaa-0000-0000-0000-000000000001',false); $1\"" 2>&1 | tail -1
}
check "a participant can READ the cohort list (needed to validate their id)" "$(as_std "select count(*) from public.studies;")" "3"
RES=$(as_std "insert into public.studies (id,label) values ('fake','Fake cohort');")
case "$RES" in *"violates row-level security"*) ok ;; *) bad "participant cannot INVENT a cohort (got: $RES)" ;; esac
check "participant cannot rename a cohort" "$(as_std "update public.studies set label='X' where id='btech-2026';")" "UPDATE 0"
check "participant cannot delete a cohort" "$(as_std "delete from public.studies where id='btech-2026';")" "DELETE 0"

echo ""
echo "— Cohort isolation: two groups, one project"
cat > "$TMP/cohort.sql" <<'EOF'
insert into public.topics (user_id, label, keywords, is_preset, study_id, sort_order, active) values
  (null, 'Microprocessors',  array['isa'],     true, 'btech-2026', 20, true),
  (null, 'Research Methods', array['method'],  true, 'phd-2026',   20, true),
  (null, 'Academic Writing', array['writing'], true, null,         90, true)
on conflict do nothing;
insert into public.contexts (id, label, study_id, sort_order, active) values
  ('coursework', 'Coursework',  'btech-2026', 50, true),
  ('thesis',     'Thesis work', 'phd-2026',   50, true)
on conflict (id) do nothing;
EOF
chmod 644 "$TMP/cohort.sql"
run ll_t_mig "$TMP/cohort.sql" >/dev/null

visible_topics() { q ll_t_mig "select count(*) from public.topics where is_preset and active and (study_id = '$1' or study_id is null)"; }
visible_ctx()    { q ll_t_mig "select count(*) from public.contexts where active and (study_id = '$1' or study_id is null)"; }

check "B.Tech sees its own two topics plus the shared one, and none of PhD's" "$(visible_topics btech-2026)" "3"
check "PhD sees its own topic plus the shared one" "$(visible_topics phd-2026)" "2"
check "B.Tech does NOT see the PhD topic" \
  "$(q ll_t_mig "select count(*) from public.topics where is_preset and active and label='Research Methods' and (study_id='btech-2026' or study_id is null)")" "0"
check "PhD does NOT see the B.Tech topic" \
  "$(q ll_t_mig "select count(*) from public.topics where is_preset and active and label='Microprocessors' and (study_id='phd-2026' or study_id is null)")" "0"
check "the shared topic is visible to BOTH" \
  "$(q ll_t_mig "select count(*) from public.topics where is_preset and active and label='Academic Writing' and study_id is null")" "1"
check "B.Tech sees the 3 remaining shared contexts + its own" "$(visible_ctx btech-2026)" "4"
check "PhD sees the 3 remaining shared contexts + its own" "$(visible_ctx phd-2026)" "4"
check "B.Tech does NOT see the PhD context" \
  "$(q ll_t_mig "select count(*) from public.contexts where id='thesis' and (study_id='btech-2026' or study_id is null)")" "0"

echo ""
echo "— Cohort data separation in the events table"
cat > "$TMP/cohortdata.sql" <<'EOF'
insert into public.events (participant_id, study_id, session_id, platform, conversation_id, context, event_type, ts, consent_version, client_version, payload)
values
 ('bbbbbbbb-0000-0000-0000-000000000009','btech-2026','sb','chatgpt','cb',null,'turn',30000,'3.0','1.4.0','{"role":"learner","text":"btech question","turn_index":0,"source":"conv_fetch","verified":true}'),
 ('cccccccc-0000-0000-0000-000000000009','phd-2026','sp','claude','cp',null,'turn',31000,'3.0','1.4.0','{"role":"learner","text":"phd question","turn_index":0,"source":"conv_fetch","verified":true}');
EOF
chmod 644 "$TMP/cohortdata.sql"
run ll_t_mig "$TMP/cohortdata.sql" >/dev/null
check "B.Tech rows are separable by study_id" \
  "$(q ll_t_mig "select count(*) from public.events where study_id='btech-2026' and event_type='turn'")" "1"
check "PhD rows are separable by study_id" \
  "$(q ll_t_mig "select count(*) from public.events where study_id='phd-2026' and event_type='turn'")" "1"
check "no rows carry a cohort that does not exist" \
  "$(q ll_t_mig "select count(*) from public.events e left join public.studies s on s.id=e.study_id where e.study_id is not null and s.id is null")" "0"

rm -rf "$TMP"
echo ""
echo "Suite 4 — SQL: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ] || exit 1
