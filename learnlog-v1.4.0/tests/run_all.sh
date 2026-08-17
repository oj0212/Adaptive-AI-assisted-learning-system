#!/usr/bin/env bash
# Run every LearnLog suite. Suites 1–3 need node + jsdom; suite 4 needs a
# running PostgreSQL 16 (set PGBIN/PGHOST/PGPORT, defaults suit a local
# server on /tmp:5433). Suite 4 is skipped, not failed, when no server is
# reachable — so the JS suites stay runnable anywhere.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE"

RC=0
echo "=================================================="
echo " LearnLog v1.3.0 — test run"
echo "=================================================="

for suite in test_widget.js test_context_pipeline.js test_background.js \
             test_attachments.js test_inject_uploads.js test_options.js \
             test_packaging.js; do
  node "$suite" 2>&1 | grep -vE "^\[LL-(content|inject)\]|^Not implemented:"
  [ "${PIPESTATUS[0]}" -eq 0 ] || RC=1
done

PGBIN="${PGBIN:-/usr/lib/postgresql/16/bin}"
PGHOST="${PGHOST:-/tmp}"
PGPORT="${PGPORT:-5433}"
if su postgres -c "$PGBIN/psql -h $PGHOST -p $PGPORT -U postgres -c 'select 1'" >/dev/null 2>&1; then
  bash test_sql.sh || RC=1
else
  echo ""
  echo "Suite 4 — SQL: SKIPPED (no PostgreSQL reachable at $PGHOST:$PGPORT)"
fi

echo ""
echo "=================================================="
[ "$RC" -eq 0 ] && echo " ALL SUITES PASSED" || echo " FAILURES — see above"
echo "=================================================="
exit $RC
