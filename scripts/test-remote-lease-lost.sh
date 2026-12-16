#!/usr/bin/env bash
# A job whose lease ends stops polling at once with a clear message (DEVTOOL-21), and a
# device that stops answering for REMOTE_POLL_LOST_SECONDS ends the job too, instead of
# polling until the job's timeout.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
FOUNDRY_CLI=true
source "$root/scripts/lib/remote-compute.sh"
rc_lease=lease_test
log_file="$rc_work/job.log"
: >"$log_file"
operate() { echo '{"exitCode":0}'; }

# case_run <name> <error the poll fails with> <expected message>
case_run() {
  local name="$1" message="$3" started status
  POLL_ERROR="$2"
  run_shell() { echo "$POLL_ERROR" >&2; return 1; }
  started=$SECONDS
  set +e
  job check 600 true "$log_file" quiet 2>"$rc_work/stderr"
  status=$?
  set -e
  [ "$status" = 125 ] || { echo "FAIL $name: status $status" >&2; exit 1; }
  [ $((SECONDS - started)) -lt 20 ] || { echo "FAIL $name: took $((SECONDS - started))s" >&2; exit 1; }
  grep -q "$message" "$rc_work/stderr" || { echo "FAIL $name: $(cat "$rc_work/stderr")" >&2; exit 1; }
  echo "ok $name"
}

case_run "a released lease stops the job at once" \
  "run failed: operate_resource: lease lease_test has ended, so its command token no longer works" "lost lease lease_test"
case_run "a fenced lease stops the job at once" \
  "run failed: run failed: stale_lease: lease generation 2179 was superseded by 2180" "lost lease lease_test"
REMOTE_POLL_LOST_SECONDS=4 case_run "a silent device ends the job after the bound" \
  "run failed: operate_resource: the request to the server failed or timed out (ECONNRESET)" "no answer from the device for 4s"
