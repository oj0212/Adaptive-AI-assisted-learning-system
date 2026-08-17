# LearnLog v1.3.0 — Captured Signals & Event Schema

Every row in `public.events` has: `participant_id` (= Supabase auth user id,
stable across devices), `study_id`, `session_id`, `platform`, `conversation_id`,
`topic_id`, `context`, `event_type`, `ts` (UTC epoch ms — the true ordering key),
`tz_offset_min` / `local_hour` / `local_dow` (participant-local clock time),
`consent_version`, `client_version`, and a `payload` JSON with event-specific
fields.

**Reading times (v1.3.0).** `turns_ist`, `events_ist` and `daily_ist` render
`ts` as IST wall-clock (`when_ist`, e.g. "13 Aug 2026, 02:34 AM"). Storage is
unchanged — `ts` is still UTC epoch ms and still the ordering key.

**Time of day.** `ts` alone is UTC and cannot distinguish a 2am session in one
timezone from an afternoon one in another. `local_hour` and `local_dow` are the
participant's own clock, so time-of-day analysis is valid across a distributed
cohort. `time_of_day_v` aggregates on these.

Nothing is recorded for a conversation until the participant (a) is signed in,
(b) has given study consent, and (c) has answered the **per-chat** prompt
("log this chat?" → which topic → which context). See per-chat consent below.

**Context** (v1.1.0) records *why* the chat happened, chosen alongside the
topic and stamped on every row of that conversation:

| value | meaning |
|---|---|
| `tutorial` | working through a tutorial |
| `self_study` | studying independently |
| `lab` | lab work |
| `lecture` | making sense of a lecture |

The `id` values above are the analytical variable and are stable. Since
v1.3.0 the live list is **server-side** in `public.contexts`, editable by the
study admin with no rebuild; `config.js` keeps a seed used only before the
first successful fetch. Labels are display-only and safe to reword; ids must
never be changed or reused. `context` is null for rows captured before v1.1.0, for worker
rows such as heartbeats, and when `REQUIRE_CONTEXT` is false.

Context is a **top-level column, deliberately not a payload field.** The
fingerprint of a non-turn event is keyed on `payload::text`, so putting
context there would have made a context change look like a different event.

## event_type = "turn"  (the core datum)
The complete learner prompt or complete AI reply.
| payload field | meaning |
|---|---|
| role | "learner" or "ai" |
| text | full text, PII-scrubbed (emails/long numbers redacted) |
| char_len | length of text |
| turn_index | per-conversation monotonic order |
| source | `conv_fetch` (server's stored copy, ground truth) · `stream` (live SSE) · `dom` (fallback) |
| capture_method | `network` or `dom` |
| verified | true only if a stream terminated cleanly, or source=conv_fetch |
| model | model identity for AI turns when exposed by the site |
| reading_time_ms | (learner) gap between previous AI reply completing and first keystroke |
| composition_time_ms | (learner) first keystroke → send |
| edits | (learner) count of delete operations while composing |
| paste_into_input | (learner) paste count into the input box |
| away_during_reply | (ai) whether the tab lost focus while the reply generated |
| is_update | true when this row supersedes an earlier, less-complete copy |
| index_authoritative | true when turn_index came from server history or DOM position rather than a provisional guess |

**turn_index is the message's position in the conversation** and is stable
across page loads. It is taken from the server's own ordering (`conv_fetch`)
or from DOM position, and a provisional value assigned to a live stream turn is
corrected as soon as either authority reports. This stability is what makes the
database dedupe key work and what keeps prompt/response pairing correct.

### Completeness model (why three sources)
1. **stream** — captured live as the reply generates; sealed `verified=true` only
   on an explicit terminal signal.
2. **conv_fetch** — the site's own "load full conversation" response, i.e. the
   server's complete stored copy. This is the ground-truth backstop: even if a
   live stream was missed or truncated, the full text is recovered here.
3. **dom** — last resort; `verified=false`.

The `turns_complete` SQL view reconciles these per turn (rank
conv_fetch > stream+verified > stream > dom; ties → longest text). The
`completeness_audit` view flags any turn or conversation that is still DOM-only,
so completeness can be **proven** before analysis.

### Pre-consent capture
Turns that occur while the "log this chat?" prompt is still on screen — i.e.
the opening exchange of every new conversation — are **held**, not discarded.
On "yes" they are released and stamped with the chosen topic, the chosen
context, and `held_pre_consent = true`. On "no" they are destroyed without ever leaving the
browser.

## Per-chat consent + topics + context
- Consent is asked **once per conversation** via a shadow-DOM widget
  (CSS-isolated, and since v1.1.0 event-isolated too: the host page's own
  keyboard and click handlers can no longer see the widget's events, which
  is what stopped keystrokes landing in the site's message box).
- On "yes", the participant picks a **topic**, then a **context**. Topics
  group logged chats across conversations *and across LLMs*
  (ChatGPT/Claude/Gemini). A related-topic hint is offered when a new chat's
  first prompt overlaps an existing topic.
- Confirm stays disabled until both are chosen, so an incomplete answer
  cannot be submitted.
- The decision is stored per (platform, conversation_id) and never re-asked.

### Topics: preset vs participant
- **Preset topics** are set by the study admin in the `topics` table
  (`is_preset = true`, no owner) and are shown to every participant under
  "Study topics". Participants can read them but RLS prevents them creating,
  renaming or deleting them.
- **Participant topics** are the existing per-person topics, shown under
  "My topics". Set `ALLOW_CUSTOM_TOPICS: false` in `config.js` to switch
  them off entirely and confine a cohort to the admin's list; this is
  enforced in the background worker, not just hidden in the UI.

## Behavioural events
| event_type | key payload | meaning |
|---|---|---|
| copy_from_ai | chars, hash_match | learner copied text matching a recent AI reply |
| focus | away_ms | returned to tab after away_ms away |
| idle | idle_ms | ≥60s no activity |
| regenerate | — | clicked regenerate/retry |
| edit_message | — | edited a prior message |
| navigation | from, to | SPA route change |
| scrollback | to_turn_ordinal, to_turn_role, from_newest_ordinal, event, dwell_ms | returned to an earlier turn; dwell measured |
| attachment | logged, items / items_meta | content stored ONLY with explicit per-upload permission; otherwise metadata only. Text-like uploads are captured as text up to 100k chars; **binaries (images, PDFs, Office docs, archives) are stored as files in Supabase Storage** and referenced by `storage_path` + `sha256` |
| heartbeat | pending_buffer, last_error, dropped_local… | periodic client health report (see `cohort_health_v`) |
| capture_warning | reason, dropped | the client had to drop data; never silent |

## Attachment files (v1.2.0)
Binary attachments are stored in a **private** `attachments` bucket, never in
`events.payload`. Each `items[]` entry carries:

| field | meaning |
|---|---|
| `storage_path` | `{participant_id}/{sha256}.{ext}` inside the bucket; null if not stored |
| `sha256` | content hash — also the object name, so identical files dedupe |
| `stored_bytes` | size actually written |
| `storage_error` | why it was NOT stored: `too_large`, `type_not_allowed`, `unknown_type`, `disabled`, `upload_failed`, `http_4xx` |
| `text` | extracted text for text-like files, PII-scrubbed, as before |
| `type_sniffed` | true when the file type came from its signature rather than the site's declaration (Gemini declares neither) |

`attachments_v` exposes all of these plus `has_stored_file`. Read a file with
the service_role key or a signed URL; there are no public URLs.

Bytes are uploaded only after the participant grants per-upload permission.
Declining discards the file reference without it ever reaching the network.

**Capture routes.** Multipart FormData uploads (Claude) and raw `PUT` bodies
to presigned URLs (ChatGPT) are both intercepted; the latter records
`via: "raw_body"`. Gemini remains DOM-grade with no upload interception.

## Privacy
- Per-chat opt-in; participants see and download their own data (options page).
- `text` is PII-scrubbed client-side before buffering.
- Attachments: metadata-only by default; content requires an explicit prompt.
  Text is PII-scrubbed; **binary files cannot be**, which is why storing them
  is gated behind consent version 3.0.
- RLS: a participant can read only their own rows; the anon key alone reads nothing.
