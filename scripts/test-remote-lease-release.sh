#!/usr/bin/env bash
# A script releases only a lease it acquired itself. A lease the caller handed over is
# shared with the caller's other jobs and outlives each of them, unless the caller asks
# for REMOTE_RELEASE_LEASE=1; REMOTE_KEEP_LEASE=1 keeps any lease.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
fake="$tmp/foundry"
cat >"$fake" <<'EOF2'
#!/usr/bin/env bash
echo "$*" >>"$FAKE_CLI_LOG"
exit 0
EOF2
chmod +x "$fake"
export FOUNDRY_CLI="$fake" FAKE_CLI_LOG="$tmp/cli.log"

# case <name> <expected: released|kept> <env assignments…>: runs rc_cleanup for a lease
# the script owns (owned=1) or was handed (owned=0).
case_run() {
  local name="$1" owned="$2" expected="$3"
  shift 3
  : >"$FAKE_CLI_LOG"
  (
    env "$@" bash -c '
      root="$1"; owned="$2"
      source "$root/scripts/lib/remote-compute.sh"
      rc_lease=lease_test
      rc_lease_owned=$owned
      rc_cleanup
    ' _ "$root" "$owned" >/dev/null 2>&1
  )
  local got=kept
  grep -q '^resource release lease_test' "$FAKE_CLI_LOG" && got=released
  [ "$got" = "$expected" ] || { echo "FAIL $name: lease $got, expected $expected" >&2; exit 1; }
  echo "ok $name"
}

case_run "own lease is released" 1 released REMOTE_KEEP_LEASE=0
case_run "own lease kept for a concurrent batch" 1 kept REMOTE_KEEP_LEASE=1
case_run "handed-over lease survives the job" 0 kept REMOTE_KEEP_LEASE=0
case_run "handed-over lease released on request" 0 released REMOTE_RELEASE_LEASE=1
case_run "keep wins over a release request" 0 kept REMOTE_KEEP_LEASE=1 REMOTE_RELEASE_LEASE=1
