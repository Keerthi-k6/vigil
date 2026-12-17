#!/bin/bash
# kill -9 recovery rehearsal: run the pipeline once per crash point with VIGIL_CRASH_AT set,
# restart it with `resume`, and assert the recovery invariants after every restart.
#
# Usage: tools/rehearse-recovery.sh <target> [crash-point ...]
# Requires: bin/vigil-env credentials, a fork with a Sonar project, and gh auth.
set -u
cd "$(dirname "$0")/.." || exit 2
TARGET="${1:?usage: rehearse-recovery.sh <target> [crash-point ...]}"; shift || true
POINTS=("$@")
[ ${#POINTS[@]} -eq 0 ] && POINTS=(scouted worktree_created tirion_test_started test_committed fix_committed ledger_midwrite suite_started patch_pushed pr_created checkpoint_saved)
mkdir -p runs/rehearsal
LOG=runs/rehearsal/rehearsal.log
: > "$LOG"
FAILED=0
declare -a RESULTS

# ---- invariant checks -------------------------------------------------------
check_invariants() { # $1 = label, $2 = run id (runs/<id>) or "-"
  local label="$1" run="$2" problems=()
  # 1. no git lockfiles anywhere under .work/<target>
  while IFS= read -r f; do problems+=("lockfile: $f"); done < <(find ".work/$TARGET" -name '*.lock' -o -name 'index.lock' 2>/dev/null)
  # 2. no orphan tirion or target-test processes
  if pgrep -fl 'tirion --prompt' >/dev/null 2>&1; then problems+=("orphan tirion process"); fi
  if pgrep -f "pytest.*$TARGET" >/dev/null 2>&1; then problems+=("orphan pytest process"); fi
  # 3. events.jsonl valid JSONL and contains a resume event
  if [ "$run" != "-" ] && [ -f "runs/$run/events.jsonl" ]; then
    while IFS= read -r line; do echo "$line" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{JSON.parse(s)})' || problems+=("events.jsonl not JSONL"); done < "runs/$run/events.jsonl" 2>/dev/null
    grep -q '"type":"resume"' "runs/$run/events.jsonl" || problems+=("no resume event in runs/$run/events.jsonl")
  fi
  # 4. ledger loadable and caps respected
  if [ -f runs/ledger.json ]; then
    node -e '
      const l = JSON.parse(require("fs").readFileSync("runs/ledger.json","utf8"));
      if (typeof l.run?.prsOpened !== "number" || l.run.prsOpened > 3) { console.error("prsOpened cap"); process.exit(1); }' || problems+=("ledger cap or corrupt ledger")
  else
    problems+=("runs/ledger.json missing after recovery")
  fi
  # 5. no duplicate PRs on the fork for vigil branches
  dup=$(gh pr list -R "$(node -e 'console.log(JSON.parse(require("fs").readFileSync("targets/'$TARGET'.json","utf8")).cloneUrl.replace(/\.git$/,""))')" --state all --json headRefName --jq '[.[]|.headRefName|select(startswith("vigil/"))] | group_by(.) | map(select(length>1)) | length')
  [ "$dup" = "0" ] || problems+=("duplicate PRs on fork: $dup")
  if [ ${#problems[@]} -eq 0 ]; then
    echo "PASS $label"
    RESULTS+=("PASS $label")
  else
    echo "FAIL $label: ${problems[*]}"
    RESULTS+=("FAIL $label: ${problems[*]}")
    FAILED=1
  fi
}

echo "=== kill -9 recovery rehearsal: target=$TARGET points=${POINTS[*]} ===" | tee -a "$LOG"

for pt in "${POINTS[@]}"; do
  echo "--- crash point: $pt" | tee -a "$LOG"
  VIGIL_CRASH_AT="$pt" bin/vigil-run run --target "$TARGET" --once --max-prs 1 --budget-usd 6 >> "$LOG" 2>&1
  code=$?
  # A crash rehearsal expects SIGKILL (137) or a resumable failure; a clean exit means the point never fired.
  if [ $code -ne 137 ] && [ $code -ne 75 ]; then
    echo "  crash did not fire (exit $code) at $pt" | tee -a "$LOG"
    check_invariants "crash:$pt(exit$code)" "-"
    continue
  fi
  echo "  crashed as planned (exit $code); resuming" | tee -a "$LOG"
  bin/vigil-run resume >> "$LOG" 2>&1
  rcode=$?
  runid=$(ls -t runs/ | grep -E '^[0-9]{4}-' | head -1)
  echo "  resume exit $rcode, run dir $runid" | tee -a "$LOG"
  check_invariants "resume-after:$pt" "$runid"
  [ $rcode -eq 0 ] || { echo "  resume exited $rcode" | tee -a "$LOG"; }
done

echo
echo "=== rehearsal summary ===" | tee -a "$LOG"
printf '%s\n' "${RESULTS[@]}"
exit $FAILED
