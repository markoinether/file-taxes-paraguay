#!/bin/bash
# Monthly run of file-taxes.sh on this Mac, started by agent-sched.
#
# The job is registered daily (agent-sched has no day-of-month schedule), and
# this wrapper decides whether today is a filing day:
#   - before the 5th of the month: nothing to do, exit 0;
#   - once this month's run succeeded (run-logs/YYYY-MM.ok): nothing to do;
#   - otherwise: run ./file-taxes.sh, keep its output in run-logs/, and send
#     one local notification with the result.
# So the filing runs on the 5th, or at the first wake after it, and a failed
# month is retried every day until it succeeds. file-taxes.sh checks the
# pending forms itself, so a second run in a month files nothing twice.
#
# Exit 0 on success, 1 on failure (agent-sched then retries and alerts).
# --force runs regardless of the date and the month marker.

set -u
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

REPO="$(cd "$(dirname "$0")/.." && pwd)"
LOG_DIR="$REPO/run-logs"
MONTH="$(date +%Y-%m)"
LABEL="$(date '+%b %Y')"
MARKER="$LOG_DIR/$MONTH.ok"
NOTIFY="$HOME/.local/bin/agent-notify"
FORCE=0
[ "${1:-}" = "--force" ] && FORCE=1

mkdir -p "$LOG_DIR"

if [ "$FORCE" -eq 0 ]; then
  if [ "$(date +%-d)" -lt 5 ]; then
    echo "Before the 5th: nothing to do this month yet."
    exit 0
  fi
  if [ -f "$MARKER" ]; then
    echo "Already ran successfully this month ($MARKER)."
    exit 0
  fi
fi

LOG="$LOG_DIR/$(date +%Y-%m-%d_%H%M%S).log"
cd "$REPO" || exit 1
# --wget-output=-q: without it (and with no WGET_OUTPUT in the env files) the
# script runs in debug mode and prints every request, the login password
# included. The sed is a second guard so no password reaches a log.
./file-taxes.sh --wget-output=-q < /dev/null 2>&1 \
  | sed -E 's/clave=[^ &"]*/clave=REDACTED/g; s/(usuario=)[^ &"]*/\1REDACTED/g' > "$LOG"
CODE=${PIPESTATUS[0]}
cat "$LOG"

# One notification per run (one-a-day rule, Marko 2026-12-15): a failure is
# sent as urgent, the monthly result as info.
notify() {
  [ -x "$NOTIFY" ] || return 0
  local sev=info; [ "$1" = fail ] && sev=urgent
  "$NOTIFY" send --source file-taxes-paraguay --id "$MONTH-$1" --severity "$sev" \
    --title "Paraguay taxes $LABEL" --message "$2" < /dev/null || true
}

# Classify. Failures inside a form print "MSG: Error ..." while the script
# still exits 0, so the output decides as much as the exit code.
if [ "$CODE" -ne 0 ] || grep -q "^MSG: Error" "$LOG"; then
  if grep -q "Incorrect login credentials" "$LOG"; then
    WHY="login refused (wrong credentials)"
  elif grep -q "captcha" "$LOG"; then
    WHY="captcha required: log in on marangatu.set.gov.py once, then rerun"
  elif grep -q "Please set login credentials" "$LOG"; then
    WHY="no credentials in .env.local"
  elif grep -q "not yet implemented" "$LOG"; then
    WHY="a form is pending that the script cannot file: file it by hand"
  else
    WHY="see run-logs/$(basename "$LOG")"
  fi
  notify fail "FAILED: $WHY"
  echo "RESULT: FAILED: $WHY"
  exit 1
fi

if ! grep -q "Checking pending forms" "$LOG"; then
  notify fail "FAILED: the script stopped early, see run-logs/$(basename "$LOG")"
  echo "RESULT: FAILED: stopped early"
  exit 1
fi

PARTS=()
grep -q "VAT filed successfully" "$LOG" && PARTS+=("VAT form 211 filed (0 PYG)")
grep -q "^MSG: Success!" "$LOG" && ! grep -q "VAT filed successfully" "$LOG" && PARTS+=("a form was filed")
grep -q "must be updated" "$LOG" && PARTS+=("profile update done")
grep -q "Please wait for the next fiscal period" "$LOG" && PARTS+=("a form waits for the next period")
grep -q "No pending actions" "$LOG" && PARTS+=("nothing pending")
[ ${#PARTS[@]} -eq 0 ] && PARTS+=("finished")
SUMMARY="OK: $(IFS=';'; echo "${PARTS[*]}" | sed 's/;/, /g')"

touch "$MARKER"
notify ok "$SUMMARY"
echo "RESULT: $SUMMARY"
exit 0
