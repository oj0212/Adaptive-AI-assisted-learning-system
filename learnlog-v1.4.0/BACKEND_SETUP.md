# LearnLog v1.4.0 — Deployment & Operations

For a semester-long study: one subject, ~200 participants, 4–5 months.
Setup is ~20 minutes. The operations section at the end is what keeps the
study healthy once it is running — read it before the cohort starts, not
after.

---

# Part 1 — Setup

## 1. Create the Supabase project
1. supabase.com → **New project**, region near your participants.
2. Save the database password.

**Tier decision (do this before the cohort, not during).** Measured storage
for the projected load — 200 participants × ~60 conversations × ~12 turns,
plus behavioural events — is **250 MB** (205 MB table + 45 MB indexes).

| | Free | Pro (~$25/mo) |
|---|---|---|
| Storage cap | 500 MB | 8 GB |
| Projected use | 250 MB (~50% headroom) | ~3% |
| Idle pause | pauses after 7 days | never |

Free tier fits, but two things argue for Pro for the study window: the
headroom disappears if participants are more active than projected, and a
free project **pauses after 7 idle days** — a semester break would pause it
mid-study. Uploads are buffered locally and are not lost when this happens,
but nothing reaches the database until someone resumes the project.

## 2. Run the schema
SQL Editor → paste all of `LEARNLOG_SQL.sql` → **Run**.

Creates `events`, `topics`, auth-scoped RLS, the dedupe index, and 14 views.

**Upgrading an existing v1.0.0 project?** Run the same file. Every v1.1.0
addition is an idempotent `ALTER`, so it is a migration rather than a reset:
no rows are touched and turn fingerprints are unchanged, which is what stops
a re-run duplicating conversations. This is verified against a real
PostgreSQL 16 in `tests/test_sql.sh`, over a *populated* database.
The file is genuinely re-runnable: views are dropped before being recreated,
because `create or replace view` cannot change a view's columns and would
otherwise fail on any mid-study schema revision.

## 3. Wire the extension
Project Settings → API → copy **Project URL** and **anon public** key into
`config.js`.

> **Rotate the key first.** The key currently in `config.js` has been in chat
> logs and zip files. Settings → API → rotate, then paste the new one. The
> anon key is safe to ship — RLS means it can do nothing on its own — but it
> should not be one with a known history.

## 4. Enable email/password auth
Authentication → Providers → **Email**: enabled.
For a supervised study turn **Confirm email** *off* and create accounts under
Authentication → Users. Leave it on if participants self-register.

The Supabase user id **is** the `participant_id`. The same login on a lab PC
and a personal laptop collates into one participant automatically — no device
fingerprinting anywhere in the system.

## 4a. Set up your cohorts  (v1.4.0)  ← **do this first**

One extension build serves every group. A participant types their **study
ID** at sign-in; it is validated against `public.studies`, and from then on
they see only that cohort's topics and contexts.

**Table Editor → `studies`**, or edit section **B0** of `LEARNLOG_SQL.sql`:

```sql
insert into public.studies (id, label, active) values
  ('btech-2026', 'B.Tech cohort 2026', true),
  ('phd-2026',   'PhD cohort 2026',    true)
on conflict (id) do nothing;
```

`id` is what students type — keep it short and hard to mistype. `label` is
shown back to them after sign-in so a wrong cohort is visible immediately.

Then set `study_id` on each topic and context:

| `study_id` value | who sees it |
|---|---|
| `'btech-2026'` | the B.Tech cohort only |
| `'phd-2026'` | the PhD cohort only |
| `null` | **every** cohort |

The four core contexts ship with `study_id` null — deliberately. `tutorial`,
`self_study`, `lab` and `lecture` mean the same thing to a B.Tech and a PhD
student, and keeping them shared keeps cross-cohort comparison clean. Give a
context a specific `study_id` only when it genuinely applies to one group
(`thesis` for PhD, say).

Check what each cohort actually sees:

```sql
select s.id as study, s.label,
       (select count(*) from public.topics t
         where t.is_preset and t.active and (t.study_id = s.id or t.study_id is null)) as topics_visible,
       (select count(*) from public.contexts c
         where c.active and (c.study_id = s.id or c.study_id is null))                 as contexts_visible,
       (select count(distinct e.participant_id) from public.events e
         where e.study_id = s.id)                                                      as participants
from public.studies s where s.active order by s.id;
```

**Why the ID is validated.** Without `public.studies`, a student who typed
`btech2026` instead of `btech-2026` would sign in happily, see an empty topic
list, and have every row stamped with a cohort that does not exist — silent
corruption found at analysis time. An unrecognised ID is now refused at
sign-in with no session left behind.

Analysis then partitions cleanly on `where study_id = 'btech-2026'`.

Retiring a cohort (`active = false`) prevents new sign-ins; existing rows are
untouched.

## 4b. Set the study's topics  ← **do this before the cohort**

Participants choose from **preset topics** you control. Edit section **B2**
of `LEARNLOG_SQL.sql` and re-run it, or add rows directly in the Supabase
table editor:

```sql
insert into public.topics (user_id, label, keywords, is_preset, study_id, sort_order, active)
values (null, 'Digital Design', array['digital','design','logic','fsm'], true, 'pilot-2026', 10, true)
on conflict do nothing;
```

`user_id` must be **null** and `is_preset` **true** — that combination is
what makes a topic visible to everyone. `keywords` feed the related-topic
hint. `sort_order` fixes the order every participant sees.

Changes are picked up on each client's next per-chat prompt. **No rebuild,
no reinstall** — this is the point of keeping the list server-side.

To retire a topic mid-study, deactivate rather than delete it, so rows
already recorded against it keep resolving their label:

```sql
update public.topics set active = false where is_preset and label = 'Digital Design';
```

Check what participants currently see:

```sql
select label, sort_order, active from public.topics where is_preset order by sort_order;
```

To confine a cohort to your list only, set `ALLOW_CUSTOM_TOPICS: false` in
`config.js` and redistribute. Participants then cannot create topics of
their own — enforced in the worker, so it holds even against a modified
page.

### Contexts — also server-side, since v1.3.0

Same mechanism as topics. **Table Editor → `contexts`**, or edit section
**B2b** of `LEARNLOG_SQL.sql` and re-run it. Clients pick changes up on their
next per-chat prompt, with no rebuild.

| Task | How |
|---|---|
| Add a context | Insert a row: `id`, `label`, `sort_order`, `active` = true |
| Reword one | Edit `label` — safe at any time |
| Reorder | Edit `sort_order` |
| Retire one | Set `active` = false |

**One rule, and it matters more than anything else on this page.** `id` is
the analytical variable — it is what lands in `events.context` and what every
analysis groups by.

- `label` is display-only. Reword it freely.
- Adding a context mid-study is safe.
- Retiring one is safe; rows already recorded against it keep their value.
- **Changing or reusing an existing `id` is not safe.** It silently splits or
  merges categories and nothing in the data will show that it happened. If a
  category's meaning changes, retire the old id and add a new one.

Check what is in use versus what is defined:

```sql
select e.context, count(*) as turns, (c.id is not null) as still_defined
from public.turns_complete e
left join public.contexts c on c.id = e.context
where e.context is not null group by 1, 3 order by 2 desc;
```

The seed list in `config.js` is now only a first-run fallback, used before
any fetch has succeeded. Keep it roughly in step with the table, but the
database is the source of truth.

**The old note, now superseded:** Topics change every
term; the context taxonomy (`tutorial`, `self_study`, `lab`, `lecture`) is
an analytical variable, and if it drifts mid-study the column stops being
comparable across participants. Changing it is a deliberate act that ships
as a version bump. Reword the `label` fields freely; never reuse or change
an existing `id`.

## 4c. Attachment storage  (v1.2.0)

`LEARNLOG_SQL.sql` creates a **private** `attachments` bucket and its
policies. Confirm it exists: Supabase → **Storage** → you should see
`attachments`, marked private.

Files are stored at `{participant_id}/{sha256}.{ext}`. Participants can write
and read only their own prefix; you read everything from the dashboard or with
the service_role key.

**Storage budget — decide before the cohort.** Text-only rows were 250 MB for
200 participants. Binary attachments are a different order of magnitude: one
screenshot is ~0.5–2 MB, a scanned PDF 5–20 MB. At 600 students the free
tier's 1 GB storage allowance will not survive contact with a single lab
week. Supabase Pro includes 100 GB. Content-addressing helps — a handout
uploaded by thirty students is stored once — but budget for the worst case.

Tune in `config.js` under `ATTACHMENTS`:

| key | meaning |
|---|---|
| `ENABLED` | master switch; `false` reverts to v1.1.0 metadata-only behaviour |
| `MAX_BYTES` | per-file cap (default 25 MB); larger files are recorded as `too_large` |
| `ALLOW_EXT` | extensions whose bytes are stored |
| `ALLOW_MIME_PREFIX` | accepted MIME prefixes for files with no useful extension |

**Consent.** `CONSENT_VERSION` is now `3.0` and the per-upload prompt is
reworded. Text is PII-scrubbed before storage; images cannot be. Get the
wording approved before the cohort sees it, and check whether your ethics
approval covers retaining student-supplied images.

## 4d. Reading times in IST  (v1.3.0)

Storage is unchanged: `ts` is UTC epoch milliseconds and remains the true
ordering key. Changing that would break ordering across a cohort spanning
more than one timezone. What is new is a readable layer:

| view | use |
|---|---|
| `turns_ist` | the primary dataset with `when_ist` ("13 Aug 2026, 02:34 AM"), `date_ist`, `time_ist`, `weekday_ist` |
| `events_ist` | every event type, same treatment, plus `received_ist` |
| `daily_ist` | one row per participant per IST day: prompts, replies, first and last activity |

```sql
select participant_id, when_ist, platform, role, left(text,60)
from public.turns_ist order by ts desc limit 20;
```

Helper functions `public.ist(ms)` and `public.ist_pretty(ms)` are available
for ad-hoc queries. They use `at time zone 'Asia/Kolkata'`, so they follow
the real timezone rules rather than a hardcoded +5:30.

**`local_hour` is not the same thing and has not been replaced.** It is the
*participant's* own clock, which is what time-of-day analysis needs. Use
`local_hour` for "do students work late at night"; use the `ist_` columns for
"what happened on Tuesday". For a cohort entirely in India they agree.

## 4e. One account per email address

Supabase enforces uniqueness on `auth.users.email`, so a second signup can
never produce a second participant id for the same address — the database
constraint guarantees it, not the client.

What v1.3.0 fixes is the confusion. To avoid revealing which addresses are
registered, GoTrue answers a duplicate signup with HTTP 200 and a decoy user
object carrying an empty `identities` array. The old client read that as
"created, please confirm your email", so a participant who had forgotten
their existing account waited for a message that would never arrive, then
tried again. The extension now detects the decoy and says plainly that the
email already has an account and they should sign in.

Audit for duplicates or shared accounts:

```sql
select email, count(*) from auth.users group by 1 having count(*) > 1;
```

## 4f. Passwords — and why they are not stored in readable form

Supabase stores a bcrypt hash in `auth.users.encrypted_password`. There is no
column anywhere holding the password itself, and this is deliberate.

Storing them in readable form would mean: students reuse passwords, so that
table would hold working credentials for their college, email and bank
accounts; the anon key ships inside the extension, so the table would sit one
RLS mistake away from the whole cohort; and at 600-student scale with the
instructor as PI it is very unlikely to survive ethics review, quite apart
from India's DPDP Act obligations on storing credentials.

The real need — *a student is locked out and the coordinator must get them
back in* — is met by either of these, neither of which requires knowing the
password.

**Reset a single participant's password** (SQL editor, service_role):

```sql
update auth.users
set encrypted_password = crypt('NewTempPass123', gen_salt('bf'))
where email = 'student@university.edu';
```

They sign in with that immediately; ask them to change it afterwards.

**Set the initial passwords yourself.** Create accounts under
Authentication → Users with passwords you generate, and keep that list in
your own institutional password manager or an access-controlled sheet — off
the research database entirely. You then know the initial credentials without
the study's own database holding them, and a leak of the research data does
not leak anyone's login.

Audit which participants have never signed in:

```sql
select email, created_at, last_sign_in_at from auth.users
where last_sign_in_at is null order by created_at;
```

## 5. Distribute to participants
`chrome://extensions` → Developer mode → **Load unpacked**.

For 200 people, prefer a Chrome Web Store **unlisted** listing: participants
install with one click and get automatic updates. Over five months you will
almost certainly ship at least one parser fix after a site redesign, and
without auto-update that means re-instructing 200 students by email.

`client_version` is stamped on every row, so after an update you can always
tell which client produced which data.

---

# Part 2 — Verify before the cohort

Run this yourself end to end. It takes five minutes and is the difference
between discovering a problem now and discovering it in December.

1. Sign in, tick study consent.
2. Open ChatGPT (or Claude/Gemini) → **new chat** → send a message.
   - The **"Log this chat?"** widget must appear. Choose **Yes** → pick a
     topic → pick a context. Your preset topics must be listed under
     "Study topics"; **Confirm** stays greyed out until both are chosen.
3. Send two or three more messages.
4. **Reload the page.** This exercises the `conv_fetch` completeness backstop
   and the reload-deduplication path.
5. Reload twice more.

Then in the SQL editor:

```sql
select * from public.capture_quality;
select * from public.completeness_audit order by pct_complete asc;

-- topic and context actually landed on the rows:
select topic_id, context, count(*) from public.turns_complete group by 1,2;
```

**What you want to see**

- `pct_verified` at or near 100 on ChatGPT/Claude.
- `completeness_audit` showing no `has_dom_only` conversations.
- **The opening exchange present.** Check explicitly — it is the turn that used
  to be lost:

```sql
select turn_index, role, held_pre_consent, left(text,60)
from public.turns_complete
where conversation_id = 'YOUR_TEST_CONV'
order by turn_index;
```

`turn_index` must start at 0, and the first two rows should carry
`held_pre_consent = true` (captured while the consent widget was open, released
when you answered).

- **Reloads must not duplicate.** Three reloads should add zero rows:

```sql
select count(*) from public.events
where conversation_id = 'YOUR_TEST_CONV' and event_type = 'turn';
```

Expect roughly one row per turn (occasionally two where a partial stream was
later completed — that is the intended audit trail, not duplication).

**Gemini is DOM-grade.** It has no parseable history endpoint, so its turns are
captured by a settled-DOM sweep and remain `verified = false`. That is honest
reporting rather than a false green light; `completeness_audit` will show it.
Validate Gemini against a live session during your pilot before relying on it
as the primary platform.

---

# Part 3 — Operations during the study

## Weekly: the one query that matters

```sql
select * from public.cohort_health_v where status <> 'ok';
```

Clients report in every six hours with buffer depth, last successful upload,
and error state. Statuses and what to do:

| status | meaning | action |
|---|---|---|
| `no_heartbeat` | never reported | extension not installed, or never signed in |
| `silent` | no report in 3 days | student may have removed it or stopped using AI |
| `data_dropped` | local buffer overflowed; events lost | **investigate immediately** — the only status that means real data loss |
| `upload_failing` | 3+ consecutive failures | network, or project paused |
| `backlog` | >5000 events queued | uploads stalled; check the project is awake |
| `signed_out` | session expired | ask the student to sign in again |
| `paused` | student paused recording | expected; confirm it is intentional |

An empty result means the whole cohort is healthy.

## Monthly

```sql
-- storage headroom
select pg_size_pretty(pg_total_relation_size('public.events'));

-- parser health per platform — a drop means a site redesign broke capture
select * from public.capture_quality;
```

```sql
-- attachment capture health: everything here should say "(stored ok)"
select coalesce(storage_error,'(stored ok)') as outcome, count(*)
from public.attachments_v where content_logged group by 1 order by 2 desc;
```

A rise in `upload_failed` means Storage is unreachable or the bucket policies
were altered. A rise in `type_not_allowed` means students are attaching
something the allowlist does not cover — worth reviewing rather than ignoring.

If `pct_verified` falls sharply on one platform, that site changed its
response shape and the parser in `inject.js` needs updating. This is the most
likely maintenance event over five months.

## If a site redesign breaks capture

Capture degrades rather than stops: the network parser fails, the DOM sweep
still collects the text, and those turns are marked `verified = false` and
flagged in `completeness_audit`. You lose verification, not the data. Fix the
parser, ship a version bump, and `client_version` tells you which rows came
from the broken window.

---

# Part 4 — Reading the data

Participants can read only their own rows. You read everything from the
dashboard (which bypasses RLS) or with the **service_role** key from a
server-side script. Never put the service_role key in the extension.

| view | use |
|---|---|
| `turns_complete` | **primary dataset** — one row per turn, most complete copy |
| `cqdi_inputs_v` | ordered (prompt, response) pairs for the CQDI-EP pipeline |
| `completeness_audit` | prove completeness before analysis |
| `capture_quality` | parser health per platform |
| `topic_streams_v` | one ordered stream per participant+topic, across LLMs; carries `topic_label`, `topic_is_preset` and `context` |
| `time_of_day_v` | engagement by participant-local clock time |
| `attachments_v` | one row per attached file: text where permitted, plus `storage_path` / `sha256` / `storage_error` for stored binaries |
| `scrollback_v` | which earlier turns were revisited, and for how long |
| `behavior_v` | focus / idle / copy / regenerate signals |
| `cohort_health_v` | operational monitoring |
| `conversations_v`, `participants_v` | summaries |

`cqdi_inputs_v` pairs each learner prompt with the **next** AI turn in
conversation order using a window function, not arithmetic on `turn_index`. A
gap — a regenerated reply, a turn recovered from a different source — no longer
mispairs a prompt with the wrong response.

---

# Part 5 — Withdrawal and deletion

```sql
delete from public.events where participant_id = 'PARTICIPANT_UUID';
delete from public.topics  where user_id       = 'PARTICIPANT_UUID';
```

The second statement removes only that participant's own topics. Preset
topics have `user_id` null and are untouched, which is intended.

**Their attachment files must be deleted too** — they live in Storage, not in
the events table, so the statements above do not touch them:

```sql
delete from storage.objects
where bucket_id = 'attachments'
  and (storage.foldername(name))[1] = 'PARTICIPANT_UUID';
```

Run this in the same session as the row deletion. Deleting the rows alone
leaves orphaned files in the bucket, which is a data-protection problem, not
merely untidy.

Participants can view and download everything held about them from the
extension's options page ("My data") at any time, which is both an ethics
requirement and the thing that makes people comfortable leaving it installed
for five months.
