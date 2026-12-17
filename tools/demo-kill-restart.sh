#!/bin/bash
# Deliberate kill-and-restart demo (recorded SEPARATELY from the untouched >=6h qualifying run).
# Walks one finding on the rehearsal target, kills the process mid-flight with SIGKILL (as an
# external kill -9 would), and shows the recovery: orphan sweep, lock cleanup, lookup-before-create,
# the resumed run finishing the same finding with no duplicated PR.
#
# Usage: tools/demo-kill-restart.sh <target>   e.g. tools/demo-kill-restart.sh bottle-cand
# Record the terminal while it runs; the transcript lands in runs/demo-kill-restart.log
set -u
cd "$(dirname "$0")/.." || exit 2
TARGET="${1:?usage: demo-kill-restart.sh <target>}"
LOG=runs/demo-kill-restart.log

{ # everything below is echoed to the log (and stdout via tee at the end)
echo "=== Vigil deliberate kill -9 demo, $(date -u +%FT%TZ), target=$TARGET ==="
echo
echo "[1/4] Fresh ledger for a clean demo..."
[ -f runs/ledger.json ] && mv runs/ledger.json "runs/ledger.demo-$(date +%s).json"
rm -f runs/ledger.json.bak runs/ledger.lock

echo
echo "[2/4] Starting the pipeline; it will be SIGKILLed during the Tirion test step."
echo "      (VIGIL_CRASH_AT=tirion_test_started makes the process kill its own group)"
VIGIL_CRASH_AT=tirion_test_started bin/vigil-run run --target "$TARGET" --once --max-prs 1 --budget-usd 6
echo "      pipeline killed, exit code $? (75 = the self-kill safety exit, 137 = SIGKILL as seen by the shell)"
echo
echo "[3/4] State right after the kill (what a morning crash would look like):"
ls .work/"$TARGET"/*/ 2>/dev/null | head -3
echo "  git lockfiles: $(find .work/$TARGET -path '*/.git/locks/*' -o -path '*/.git/index.lock' 2>/dev/null | wc -l | tr -d ' ')"
echo "  orphan tirion processes: $(pgrep -fl 'tirion --prompt' | wc -l | tr -d ' ')"
echo

echo "[4/4] Resuming. The same finding must finish with no duplicated PR."
bin/vigil-run resume
echo
echo "=== demo finished, $(date -u +%FT%TZ) — evidence in runs/<latest>/ ==="
} 2>&1 | tee "$LOG"
