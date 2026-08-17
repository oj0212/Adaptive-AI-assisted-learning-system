# LearnLog v1.4.0

Cohorts: one extension, several groups of participants, each with their own
topics and contexts.

## The problem this fixes

`study_id` existed on `topics` and `contexts` since v1.1.0, but **neither
client query filtered on it**. It was a decorative column. Put B.Tech and PhD
topics in one project and both groups saw the union of both lists. The
separation only ever worked in `events.study_id`, which is why the data
partitioned correctly while the pickers did not.

## How it works now

`public.studies` lists the cohorts. Students type their study id on the
sign-in page alongside email and password; topics and contexts are then
filtered to `study_id = theirs OR study_id is null`, and every row they
produce is stamped with their cohort.

**`study_id` NULL means shared.** The four core contexts ship shared on
purpose — it is what keeps B.Tech and PhD comparable. Set a `study_id` only
where a category should be exclusive to one group.

**A mistyped study id is rejected at sign-in.** This is the point of having a
`studies` table at all: without it, a student typing `btech2026` instead of
`btech-2026` would sign in happily, see an empty topic list, and stamp five
months of data with a cohort that does not exist. Validation happens against
the live table with the fresh token, *before* the session is committed, so a
bad id leaves no half-authenticated state behind. A retired cohort
(`active = false`) cannot be joined. An unreachable server is reported
differently from a wrong id, so "check your connection" is never confused
with "check what you typed".

Signing in also clears the cached topic and context lists, so a participant
who switches cohort never briefly sees the previous group's options.

Existing single-cohort installs keep working: with no stored cohort the
client falls back to `CONFIG.STUDY_ID`.

## Verification

**452 assertions across eight suites, all passing** (was 393).

Suite 3 gained 31 and suite 4 gained 21, covering the cohort filter, sign-in
validation, event stamping, cache clearing on cohort switch, and the
studies-table RLS matrix exercised as a real `authenticated` role.

Pointed at v1.3.0, suite 3 fails **20 assertions**, among them
`COHORT ISOLATION: they do NOT see the PhD topic` — the leak was real and is
reproducible, not a theoretical concern.

Suite 4 additionally seeds two cohorts plus a shared topic in one database
and confirms each group sees its own plus the shared one and nothing of the
other's, in both directions.

## Not built: plaintext password storage

This was requested and I declined. Reasons are in BACKEND_SETUP.md §4f,
along with the two mechanisms that solve the underlying problem — an admin
password reset via `service_role`, and coordinator-set initial passwords.
Supabase stores bcrypt hashes; a parallel plaintext column would put every
participant's reused passwords one misconfigured policy away from exposure,
and the anon key ships inside the extension.

## Before deploying

1. Run `LEARNLOG_SQL.sql` — creates `public.studies`; existing data untouched.
2. Edit section **B0** to your real cohort ids. Keep them short and hard to
   mistype.
3. Assign `study_id` on preset topics and contexts. Leave it NULL for
   anything both groups should see.
4. Tell each group their study id. Reload the extension — **everyone must
   sign in again**, since existing sessions have no cohort recorded.

---

# LearnLog v1.4.0

Cohorts. One extension build now serves multiple participant groups — B.Tech
and PhD, or any other split — each seeing only their own topics and contexts.

## The gap this closes

`study_id` existed on `topics` and `contexts` since v1.1.0 but **neither
query filtered on it**. The column was decorative: every participant saw
every active topic and context in the project. Two groups sharing one
project would each have got the union of both lists. I flagged this as a
limitation earlier and should have fixed it then.

## How it works

The participant enters a **study ID** at sign-in alongside email and
password. It is validated against a new `public.studies` table, stored, and
thereafter:

- filters topics and contexts (`study_id = mine OR study_id is null`)
- is stamped on every event row, replacing the build-time constant

`study_id` null means **shared with every cohort** — useful for a topic like
"Academic Writing", and the default for the four core contexts, which mean
the same thing to both groups.

**The ID is validated, not merely accepted.** A student who typed
`btech2026` instead of `btech-2026` would otherwise sign in happily, see an
empty topic list, and have every row stamped with a nonexistent cohort —
silent corruption discovered at analysis time. An unknown or retired ID is
refused with no session left behind, and the message distinguishes a wrong
ID from an unreachable server, because the remedies differ.

Signing in or out clears the cached lists, so on a shared lab machine the
next participant cannot see the previous one's topics or have their events
stamped with the previous cohort.

`CONFIG.STUDY_ID` remains only as a fallback for a legacy install that has
not signed in again.

## Verification

**452 assertions across eight suites, all passing** (was 393).

| suite | n | change |
|---|---|---|
| 3 background worker | 85 | +31: cohort isolation, ID validation, cache clearing, event stamping |
| 4 SQL | 94 | +21: studies RLS matrix, cross-cohort visibility, data separation |
| 7 options page | 41 | +7: study ID field, error messages, cohort confirmation |

The isolation tests would pass vacuously against a stub that ignored the
query, so the test double reproduces PostgREST's
`or=(study_id.eq.X,study_id.is.null)` semantics and the assertions check
both directions: B.Tech sees its own and the shared topic but not the PhD
one, and the mirror image.

## Before deploying

1. Run `LEARNLOG_SQL.sql` — creates `public.studies`; existing data untouched.
2. Add your cohorts in section **B0**, then set `study_id` on each topic and
   context (null = shared).
3. Reload the extension. `client_version` is `1.4.0`.
4. **Existing participants must sign in again** to pick up a cohort. Until
   they do, their events fall back to `CONFIG.STUDY_ID`. Tell them their
   study ID before they next open the extension.

---

# LearnLog v1.3.0

Four changes, all additive. The capture pipeline is untouched.

## Contexts are now server-controlled, like topics

The list lives in `public.contexts` and is read-only to participants. Add,
reword, reorder or retire a context in the Supabase dashboard and clients
pick it up on their next per-chat prompt — no rebuild, no reinstall.

I had argued for keeping this in `config.js` on the grounds that a taxonomy
which drifts mid-study stops being comparable across participants. That risk
is real but it is a *governance* problem, not an argument for making the
change require a code deploy. It is now handled where it belongs: the id is
documented as immutable in the SQL, in the deployment guide and in a comment
above the seed data, and a monitoring query reports any value in use that is
no longer defined.

`config.js` keeps a seed list, used only on a fresh install before the first
successful fetch, so a first run on a flaky connection still has a usable
picker. An empty or failed server response falls back to the cache rather
than stripping every option from the prompt — an admin mid-edit must not
leave participants unable to log a chat.

## Times are readable, in IST

Storage is unchanged: `ts` stays UTC epoch milliseconds and remains the
ordering key. Three new views add a readable layer — `turns_ist`,
`events_ist`, `daily_ist` — with `when_ist` rendering as "13 Aug 2026,
02:34 AM", plus `public.ist()` and `public.ist_pretty()` for ad-hoc queries.
They use `at time zone 'Asia/Kolkata'` rather than a hardcoded offset.

The options page now shows a participant's own data in IST too, and prefers
the event's `ts` over `inserted_at` so a chat buffered offline shows when it
*happened*, not when it uploaded.

`local_hour` is untouched and still means the participant's own clock, which
is what time-of-day analysis needs. The two answer different questions.

## Icons

The three icon files in the previous packages were 1x1 placeholders — I never
had the original artwork, and a blank toolbar button is what that produces.
These are new icons drawn to match the extension's existing palette (the teal
`#14463a` and `#36b390` already in `popup.html`): a chat bubble containing a
rising bar chart. **If you have the original files, drop them into `icons/`
and they will take precedence.** Suite 8 now fails on a placeholder, so this
cannot recur silently.

## One account per email address

Supabase already enforced this at the database level; a second signup could
never create a second participant id. The defect was in the reporting. GoTrue
answers a duplicate signup with HTTP 200 and a decoy user carrying an empty
`identities` array, to avoid revealing which addresses are registered — and
the old client read that as "created, check your email". Participants waited
for a confirmation that would never arrive, then tried again.

The decoy is now detected and the participant is told plainly to sign in
instead. Unrelated signup errors pass through unchanged.

## Verification

**393 assertions across eight suites, all passing** (was 288).

| suite | n | change |
|---|---|---|
| 1 widget | 52 | — |
| 2 context pipeline | 23 | — |
| 3 background worker | 54 | +21: server-side contexts, fallbacks, duplicate email |
| 4 SQL | 73 | +27: contexts RLS matrix, IST views and functions |
| 5 attachments | 74 | — |
| 6 upload interception | 35 | — |
| 7 options page | 34 | +9: IST rendering, buffered-event times |
| 8 packaging | 48 | new: icon dimensions, version agreement, manifest wiring |

Suite 4 exercises the contexts RLS as a real `authenticated` role: a
participant can read the list but gets `violates row-level security` adding
one, and `UPDATE 0` / `DELETE 0` renaming, retiring or deleting one. The
admin's own edits through the dashboard role succeed.

Two of my test expectations were wrong and the code was right, which is worth
recording: `ist_pretty(1786568648830)` returns "13 Aug 2026, 02:34 AM", and
the field data for that exact timestamp recorded `local_hour = 2`. The
conversion agrees with a real captured row.

## Before deploying

1. Run `LEARNLOG_SQL.sql` — creates `public.contexts` and the IST views;
   existing data untouched.
2. Edit section **B2b** if you want contexts beyond the four seeded.
3. Reload the extension. `client_version` is now `1.3.0`; consent version is
   unchanged at 3.0, so nobody is re-prompted.

---

# LearnLog v1.2.1

A field fix. v1.2.0 stored attachments correctly on ChatGPT and Claude, but
Gemini uploads landed as `unknown_type` with the right byte count and nothing
else — bytes captured, file refused.

## Gemini sends bytes with no filename and no content type

The allowlist matches on extension or MIME prefix, and Gemini's uploads carry
neither, so it correctly refused rather than storing an unidentified blob. The
refusal was right; the inputs were missing.

Attachments are now identified by their **file signature** when the site
declares nothing — PNG, JPEG, GIF, BMP, WebP, PDF, ZIP, GZIP, 7z, RAR and
legacy OLE2 documents. This is better evidence than the fields it replaces: a
filename is a claim the site makes, whereas the first bytes are the file
itself.

Three tiers, most trustworthy first:

1. **Declared filename** — carries the most information, and distinguishes
   `.docx` from a bare `.zip` (Office formats *are* ZIP containers, so
   sniffing alone would downgrade them).
2. **File signature** — the fallback when there is no name, and the Gemini
   fix.
3. **Declared MIME type** — for pasted screenshots, which have `image/png`
   but no filename.

Rows gain `type_sniffed`, recording whether the type came from the bytes
rather than the site, so a coarse `.zip` label is always explainable.

## Bytes are now read once

The old order asked the allowlist first, using only the declared name and
type, and read the file afterwards — so a file whose type could only be
learned from its bytes was refused before anything was read. Reading now
happens first, and the same buffer serves the sniff, the allowlist decision,
the SHA-256 and the upload.

## Verification

**288 assertions across seven suites, all passing** (was 274). Suite 5 gains
13 covering the nameless-and-typeless case for PNG, PDF, ZIP and JPEG, plus
two that pin the boundaries: unidentifiable bytes are still refused as
`unknown_type` and never hoovered up, and a declared `.docx` filename still
beats the ZIP signature.

Confirmed working in the field before this fix: ChatGPT and Claude both store
files, and the same PDF uploaded to both platforms deduped to a single object
— content-addressing behaving as designed.

---

# LearnLog v1.2.0

Binary attachment capture, plus a fix to the "My data" preview. The capture
pipeline is extended, never rewritten: turn ingestion, reconciliation,
indexing, dedupe fingerprints and the events queue are all untouched.

## Attachments are now actually stored

Previously only *text-like* files had their content captured; images, PDFs,
archives and Office documents contributed metadata only. That was a
deliberate v1.0.0 decision, documented in `inject.js` — not a bug, but not
what the study needs.

Now captured: **images** (png, jpg, gif, webp, heic, tiff, svg), **PDFs**,
**Office documents** (docx, xlsx, pptx and their OpenDocument equivalents),
**archives** (zip, tar, gz, 7z, rar), and the existing text and code
formats. Configurable via `ATTACHMENTS.ALLOW_EXT` in `config.js`.

**Bytes go to Supabase Storage, not the events table.** Base64 in the
payload would inflate every file by a third, would make the non-turn
fingerprint `md5(payload::text)` hash an entire file on every insert, and
would put megabyte rows inside the table `turns_complete` full-scans. The
event row carries `storage_path`, `sha256`, `stored_bytes` and
`storage_error`; `attachments_v` resolves them.

Objects are **content-addressed** at `{participant_id}/{sha256}.{ext}`, so
thirty students uploading the same lab handout store it once, and a retry
after an ambiguous failure lands on the same path rather than duplicating.

The bucket is **private** — no public URLs. Bucket RLS mirrors the events
policies: a participant may write and read only their own uuid prefix. There
is deliberately no client-side delete policy, so an event row can never
point at an object a participant silently removed.

### ChatGPT attachments were never intercepted at all

Not a policy gap — a transport one. ChatGPT does not upload attachments as
multipart FormData; it requests a presigned URL from `/backend-api/files`
and then `PUT`s the raw bytes to blob storage. That body is a `File`, not
`FormData`, so v1.1.0's interceptor never saw it. This is why ChatGPT
attachments produced **no row at all**, while Claude's produced a row
without content — two different symptoms, two different causes.

`inject.js` now intercepts raw `Blob`/`File` bodies on `PUT`/`POST` in both
the fetch and XHR paths, recovering the filename from the presigned URL when
the Blob carries none. Suite 6 proves the gap was real: pointed at v1.1.0 it
fails 15 assertions, and ChatGPT's raw PUT yields zero captured items.

### Where the upload happens, and why

In `content.js`, not the worker. `chrome.runtime.sendMessage` is
JSON-serialised, so a `Blob` cannot survive that hop; base64ing it across
would reintroduce the inflation we are avoiding. `postMessage` from
`inject.js` structured-clones the `File` natively, so the bytes arrive
intact and are uploaded straight from there. **The worker remains the sole
owner of the event queue, unchanged** — a 25 MB upload on bad wifi can never
stall turn capture.

### Degradation is explicit

A file that is not stored always says why: `too_large`, `type_not_allowed`,
`unknown_type`, `disabled`, `upload_failed`, or `http_4xx`. An empty bucket
is never a mystery. 5xx and network errors retry with exponential backoff;
4xx does not, because it will not succeed. Metadata is recorded either way,
so an upload is never invisible to the study.

### Consent

`CONSENT_VERSION` is bumped **2.0 → 3.0** and the per-upload prompt is
reworded. This is not cosmetic: text is PII-scrubbed before storage and
images cannot be. Someone who agreed to "log the attachment content" for a
`.py` file did not agree to their photographs being retained. **The new
wording needs Prof. Gandhi's approval, and at 600-student scale this
plausibly needs an IRB amendment.**

## "My data" showed the oldest 40 rows

Rows are fetched in ascending time order — correct for the CSV/JSON export,
which is an analysis artefact. But the preview sliced from the front, so a
participant opening "My data" in month four saw their first week. It now
shows the **40 most recent, newest first**, and the caption says so. Exports
remain chronological and complete; only the on-screen window changed.

The export also gained `context`, `storage_path` and `sha256`, so a
participant can see exactly which of their files was kept.

## Verification

**274 assertions across seven suites, all passing** (was 136).

| suite | n | covers |
|---|---|---|
| 1 widget | 52 | consent widget, topic/context steps, v1.0.0 glitch regressions |
| 2 context pipeline | 23 | context stamping, pre-consent hold and release |
| 3 background worker | 33 | preset fetch, untrusted input, policy enforcement |
| 4 SQL | 46 | real PostgreSQL 16: migration, RLS, storage bucket, views |
| 5 attachments | 60 | permission gate, allowlist, upload, every degradation path |
| 6 upload interception | 35 | real `inject.js`: multipart, raw PUT, XHR, narrowness |
| 7 options page | 25 | preview ordering, export integrity, HTML escaping |

Suites 1–3 and 5–7 load the **real** `content.js`, `inject.js`,
`background.js` and `options.js`.

Two cross-version checks establish that the new tests detect real defects
rather than describing new code:

- Suite 6 against v1.1.0's `inject.js`: **15 failures**, including zero
  items captured from ChatGPT's raw PUT.
- Suite 1 against v1.0.0's `content.js`: **26 failures** (unchanged).

Suite 4 additionally confirms the storage RLS by attempting a cross-prefix
write as a real `authenticated` role, which is rejected, and re-confirms
that turn fingerprints are byte-identical across the migration.

## Before deploying

1. Run `LEARNLOG_SQL.sql`. It creates the `attachments` bucket and its
   policies; existing data is untouched.
2. Confirm **Storage** is enabled on the Supabase project. Attachments need
   headroom the 500 MB free tier does not have — 600 students × a handful of
   screenshots each will exceed it. Pro includes 100 GB.
3. Get the reworded consent prompt approved before the cohort sees it.
4. Reload the extension. `client_version` is now `1.2.0`.
5. Attach an image on ChatGPT and on Claude, then check:
   `select file_name, storage_path, storage_error from public.attachments_v order by inserted_at desc;`

---

# LearnLog v1.1.0

Two features requested by the study supervisor, built on v1.0.0 with the
capture pipeline untouched. Everything here is additive: `inject.js` is
byte-identical, network interception, turn indexing, completeness
reconciliation and the dedupe fingerprint are unchanged.

## Preset topics (admin-controlled)

The study admin now sets the topic list — e.g. "Digital Design" — and every
participant sees it in the "log this chat?" prompt. Presets live in the
existing `topics` table flagged `is_preset`, with no owner, so
`events.topic_id`, `topic_streams_v` and the offline-topic reconciliation
all keep working unchanged. A second table would have meant reworking all
three for no gain.

Edit the list in section B2 of `LEARNLOG_SQL.sql`, or directly in the
Supabase table editor. Clients pick changes up on their next prompt — **no
rebuild and no reinstall**, which is what makes this workable at cohort
scale. Retire a topic with `active = false` rather than deleting it, so
rows already recorded against it keep resolving their label.

RLS was tightened to match: participants read presets but cannot create,
rename or delete them. Without the `is_preset = false` clause on the write
policies, any participant could have inserted a self-owned preset and had
it appear in all 200 participants' dropdowns.

## Learning context

`events.context` records *why* a chat happened — `tutorial`, `self_study`,
`lab`, `lecture` — chosen on the same per-chat prompt immediately after the
topic, and stamped on every row that conversation produces, including the
turns released from the pre-consent holding queue.

The taxonomy lives in `config.js`, deliberately opposite to topics. Topics
change every term. The context taxonomy is an analytical variable: if it
drifts mid-study the column stops being comparable across participants, so
changing it costs a version bump. The `id` values are what land in the
database and are stable forever; `label` is display-only.

Threaded through `turns_complete`, `cqdi_inputs_v`, `turns_all`,
`topic_streams_v`, `conversations_v` and `behavior_v`, and added to the
participant's own CSV/JSON export.

Two new switches in `config.js`:

- `REQUIRE_CONTEXT` — when false, a topic alone can confirm and `context`
  is null.
- `ALLOW_CUSTOM_TOPICS` — when false, "+ Create new topic…" disappears from
  the prompt and the options page, and the cohort chooses only from the
  admin's list. Enforced in the background worker, not just hidden in the
  UI: the content script runs in a page the study does not control, so a
  topic or context arriving from it is treated as untrusted input.

## Widget defects fixed (all present in v1.0.0)

Five of these predate this release and were found while adding the context
step. Each has a regression test that fails against v1.0.0 and passes now.

**Host pages were stealing keystrokes.** Shadow DOM isolates styles but not
events — they still bubble to `document`, where ChatGPT's and Claude's
handlers act on them (`/` jumps to the composer, Enter sends). Typing in
the widget could land in the site's message box. Thirteen event types are
now contained at the card.

**Clicks landing on content inside a button did nothing.** The handler read
`e.target.getAttribute("data-act")`, which is null when the click resolves
to a nested node, so the widget looked frozen. Now `closest()`.

**Re-prompting the same chat destroyed a half-finished answer.** A
`force: true` retry bypassed the `askingConsent` guard and rebuilt the
card, discarding an already-chosen topic. A re-show for the same
conversation is now a no-op; anything that does tear the card down reports
a dismissal, so the existing re-ask machinery still engages and the chat is
never left silently unprompted.

**`"(suggested)"` was being written to the database** as the topic label,
because the label was read back from the option's visible text. It now
comes from `data-label`.

**The suggested topic appeared twice** in the dropdown — once promoted and
once in the main list.

**With no topics at all, the select opened pre-selected on "+ Create new
topic…"** while its text field stayed hidden, so Confirm silently did
nothing. There is now a placeholder option, the field's visibility is
initialised from the rendered state rather than waiting for a `change`
event, and Confirm stays disabled until the answer is complete — which
makes a stray click during the layout shift a no-op rather than a bad
record.

## Verification

**136 assertions across four suites, all passing.** Suites 1–3 load the
real `content.js` and `background.js`; a reimplementation would have passed
happily through every bug above.

- **Suite 1 (52)** drives the real widget in jsdom. Pointed at v1.0.0 it
  fails 26 assertions, which is the evidence that the glitch tests detect
  real defects rather than describing the new code.
- **Suite 2 (23)** drives the real capture pipeline via the existing
  `__LL_TEST_HOOK__` — the pre-consent hold, release, and decline paths.
- **Suite 3 (33)** imports the real service worker with stubbed browser
  globals and drives its message router, including the untrusted-input and
  policy-switch boundaries.
- **Suite 4 (28)** runs against a real PostgreSQL 16, not a linter:
  fresh install, migration over a **populated** v1.0.0 database, second
  consecutive run, the RLS matrix exercised as the `authenticated` role,
  and context through every view.

The migration check that mattered most: **turn fingerprints are
byte-identical before and after**. Had the new columns disturbed the
generated fingerprint, every page reload would have re-inserted entire
conversations — the 1.7 GB defect fixed in v1.0.0.

`tests/` can be deleted before a Chrome Web Store submission; it is not
referenced by the manifest.

## Before deploying

1. Run `LEARNLOG_SQL.sql` in the Supabase SQL editor. It is a migration on
   an existing project — no data is touched.
2. Edit the preset topics in section **B2** to your actual course topics.
   The seeded "Digital Design" row is an example.
3. Reload the extension on each device. `client_version` is now `1.1.0`,
   so rows from before and after the change are always distinguishable.
4. Confirm the prompt shows your topics and the four contexts, then check
   `select * from public.turns_complete where context is not null limit 5;`

---

# LearnLog v1.0.0

Production release for the semester-long study (200 participants, 4–5 months).
v0.9.0 was feature-complete but **not deployment-safe**: four defects caused
silent data loss and three stated requirements were not actually working.

## Critical fixes (silent data loss)

**The opening exchange of every conversation was permanently lost.**
Turns captured before the consent widget was answered were discarded, and the
backfill could not recover them because a DOM copy loses the reconciliation
contest to the stream copy already in memory. Turns are now *held* during the
consent window and released on "yes" (stamped `held_pre_consent`) or destroyed
on "no". This was the most costly bug: the opening prompt shows how a student
frames a problem.

**The upload queue deadlocked permanently and silently.**
A single duplicate row returned HTTP 409 and rejected the entire 50-row batch;
the same batch was then re-taken every cycle, forever. One duplicate ended a
participant's uploads for the rest of the semester with no visible symptom.
Now: `on_conflict=fingerprint` with `resolution=ignore-duplicates`, retryable
vs. non-retryable classification, and a per-row fallback so one bad row cannot
block the other 49.

**Every page reload re-inserted the entire conversation.**
The dedupe fingerprint included the capture timestamp, so re-fetched history
never matched. Projected 1.7 GB against a 500 MB ceiling. The fingerprint is
now keyed on position and content; reloads are byte-identical and ignored,
while a genuinely more complete copy still lands as a new version.

**`turn_index` was unstable, corrupting the analysis dataset.**
It came from a per-page-load counter, so the same turn got different indices on
different loads — defeating the dedupe key and mispairing prompts with the
wrong responses. It is now the message's position in the conversation, taken
from server ordering or DOM position. Index authority is deliberately
*independent* of text reconciliation: a DOM copy can lose the text contest and
still be the authority on position.

## Requirements that were not actually working

- **Time of day** — only UTC was stored. Added `tz_offset_min`, `local_hour`,
  `local_dow` and a `time_of_day_v` view.
- **Attachments** — the permission prompt existed but both branches stored
  metadata only. Content is now genuinely captured (Claude's inline extraction
  plus a general FormData interceptor), text-like files up to 100k chars,
  binaries metadata-only. Declined uploads never put content in the buffer.
- **Gemini** — no model identity and no completeness backstop. Added UI-based
  model detection and a settled-DOM sweep. Gemini turns remain
  `verified = false`, which is honest rather than a false green light.

## Operational hardening

- **Heartbeat + `cohort_health_v`** — clients report every 6h; a silently
  broken client is now visible within a day instead of at the end of the study.
- Bounded local buffer with loss accounting (was unbounded → silent loss).
- Dismissed consent prompts are re-asked; failed prompts retry with backoff.
- Offline-created topics reconcile to real server IDs, rewriting the cache,
  the per-conversation decisions, and any buffered events.
- Sign-out surfaced in the popup.
- `client_version` stamped on every row.

## Fixes found by testing against real Postgres

- **The SQL file was not actually idempotent.** `create or replace view` cannot
  change a view's columns, so any mid-study view revision would have failed.
  Views are now dropped before recreation.
- A NULL-comparison bug in `attachments_v` silently dropped the metadata of
  every declined attachment.

## Verification

- **55 assertions passing** across three suites. The harness loads the real
  `content.js` in jsdom, so tests exercise production paths.
- Schema applied to real PostgreSQL 16; runs clean twice in a row.
- Reload-deduplication proven: 3 reloads → 0 duplicate rows, while a more
  complete copy still supersedes.
- **Storage measured, not estimated**: 288,000 rows (full projected cohort) =
  250 MB with indexes, against a 500 MB free-tier cap.
- Query performance: 11 ms per participant, 668 ms for a full 144k-turn scan.

## Before the cohort

1. Rotate the Supabase anon key in `config.js`.
2. Decide the project tier (free fits at ~50% headroom; Pro removes the 7-day
   idle pause and the headroom risk).
3. Run the pilot verification in `BACKEND_SETUP.md` Part 2 — especially the
   check that the opening exchange is present and reloads do not duplicate.
4. Validate Gemini against a live session if it will be the primary platform.

`tests/` can be deleted before a Chrome Web Store submission; it is not
referenced by the manifest.
