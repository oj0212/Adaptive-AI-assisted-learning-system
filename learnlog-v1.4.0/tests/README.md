# LearnLog tests

```bash
bash tests/run_all.sh
```

452 assertions across eight suites. All but suite 4 need only `node` and
`jsdom`; suite 4 needs a PostgreSQL 16 server and is **skipped, not
failed**, when none is reachable.

| suite | assertions | what it covers |
|---|---|---|
| `test_widget.js` | 52 | the real consent widget in jsdom — topic/context steps, admin policy switches, and the five v1.0.0 glitch regressions |
| `test_context_pipeline.js` | 23 | the real capture path via `__LL_TEST_HOOK__` — context stamping, the pre-consent hold and release, declining |
| `test_background.js` | 85 | the real service worker with stubbed browser globals — preset fetch, untrusted context input, policy enforcement |
| `test_sql.sh` | 94 | real PostgreSQL 16 — fresh install, migration over a populated v1.0.0 database, idempotency, the RLS matrix, context through the views, the attachments bucket and its policies |
| `test_attachments.js` | 74 | the real attachment path — permission gate, allowlist, Storage upload, and every degradation path |
| `test_inject_uploads.js` | 35 | the real `inject.js` — multipart uploads, ChatGPT's raw presigned PUT, XHR, and that ordinary traffic is not swept up |
| `test_options.js` | 41 | the real options page — newest-first preview, IST rendering, chronological export, HTML escaping |
| `test_packaging.js` | 48 | manifest wiring, icon dimensions (catches 1x1 placeholders), version agreement across files |

Every suite but 4 loads the **real** `content.js`, `inject.js`,
`background.js` or `options.js`. A reimplementation would have passed
happily through every bug these releases fix.

## Proving the regression tests are real

A regression test that passes against the buggy version is not a regression
test. Both sets were checked by pointing them at the previous source:

```bash
# 26 failures — the v1.0.0 widget glitches
mkdir -p /tmp/v100 && cp <v1.0.0 content.js> /tmp/v100/
LL_SRC=/tmp/v100 node tests/test_widget.js

# 15 failures — ChatGPT's raw PUT captured nothing in v1.1.0
mkdir -p /tmp/v110 && cp <v1.1.0 inject.js> /tmp/v110/
LL_SRC=/tmp/v110 node tests/test_inject_uploads.js
```

## Suite 4 setup

Defaults assume a local server on `/tmp:5433`. Override with `PGBIN`,
`PGHOST`, `PGPORT`. `tests/fixtures/LEARNLOG_SQL_v1.0.0.sql` is the
previous schema, kept so the migration path can be re-tested against a
realistic starting point rather than an empty database.

`tests/` is not referenced by the manifest and can be deleted before a
Chrome Web Store submission.
