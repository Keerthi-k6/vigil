#!/bin/bash
# The untouched >=6h qualifying run (WeMakeDevs Night Shift). Started once, then left alone:
# no deliberate kills, no manual edits. A monitor loop keeps it alive until 6 hours pass, using
# `resume` if the pipeline ever halts on a transient error (exit 1). Evidence lands in runs/.
#
# Usage: nohup tools/qualifying-run.sh > runs/qualifying-live.log 2>&1 &
set -u
cd "$(dirname "$0")/.." || exit 2
START=$(date +%s)
SIX_HOURS=$((6 * 3600))
BUDGET=15
echo "=== qualifying run started $(date -u +%FT%TZ), budget \$$BUDGET, 6h window ==="

run_round() { # $1 = target, $2 = max-prs
  echo "--- $(date -u +%FT%TZ) target=$1 max-prs=$2" | tee -a runs/qualifying/rounds.log
  bin/vigil-run run --target "$1" --max-prs "$2" --budget-usd "$BUDGET" | tee -a runs/qualifying/rounds.log
}

mkdir -p runs/qualifying
# Phase 1: work the findings (libtmux has the real remaining findings; matrix supplies the
# withheld-with-reason false positives that are the honest bulk of Sonar data).
# Matrix findings are S3403 false positives (the first live round produced a speculative fix on
# one, closed on the fork with the reason); they are deliberately NOT in the qualifying run.
# bottle-cand is excluded: its S930s are already fixed as PRs 1-3 on the bottle fork, which is at
# the 3-open-PR cap. Nothing new to attempt there.
run_round libtmux 2

# Phase 2: hold the window. Resume any halted run (transient errors only); no new work once the
# budget or the finding pool is exhausted — the point is 6 continuous hours of supervised autonomy.
while [ $(( $(date +%s) - START )) -lt $SIX_HOURS ]; do
  sleep 300
  # If a run dir is left in 'running' state by a crash, resume it. Otherwise this is a no-op.
  out=$(bin/vigil-run resume 2>&1) || true
  case "$out" in
    *nothing_to_resume*) : ;;
    *) echo "resume: $out" | tee -a runs/qualifying/rounds.log ;;
  esac
  echo "held: $(( ($(date +%s) - START) / 60 )) minutes" >> runs/qualifying/hold.log
done
echo "=== qualifying run finished $(date -u +%FT%TZ) ===" | tee -a runs/qualifying/rounds.log
