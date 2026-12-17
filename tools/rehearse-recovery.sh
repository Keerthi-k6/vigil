#!/bin/bash
# kill -9 recovery rehearsal: for each crash point, run the pipeline with VIGIL_CRASH_AT set,
# restart it with `resume`, and assert the recovery invariants after every restart.
#
# Usage: tools/rehearse-recovery.sh <target> [crash-point ...]
#
# Each crash point is rehearsed against its own finding so the crash always fires on a fresh,
# unfinished issue (a finished finding would leave nothing to crash on). The caller picks a
# target whose Sonar project still has several eligible findings.
set -u
cd "$(dirname "$0")/.." || exit 2
TARGET="${1:?usage: rehearse-recovery.sh <target> [crash-point ...]}"; shift || true
POINTS=("$@")
[ ${#POINTS[@]} -eq 0 ] && POINTS=(scouted worktree_created tirion_test_started test_committed fix_committed ledger_midwrite suite_started patch_pushed pr_created checkpoint_saved)
mkdir -p runs/rehearsal
LOG=runs/rehearsal/rehearsal.log
: >> "$LOG" 2>/dev/null || : > "$LOG"
FAILED=0
declare -a RESULTS

# ---- invariant checks -------------------------------------------------------
check_invariants() { # $1 = label, $2 = run id (runs/<id>) or "-", $3 = expected recovery event (default: resume)
  local label="$1" run="$2" recover_ev="${3:-resume}" problems=()
  # 1. no git lockfiles in the target cache or its worktrees (venv/.lock is not a git lock)
  while IFS= read -r f; do problems+=("git lockfile: $f"); done < <(find ".work/$TARGET" -path '*/.git/locks/*' -o -path '*/.git/index.lock' 2>/dev/null)
  # 2. no orphan tirion or target-test processes
  pgrep -fl 'tirion --prompt' >/dev/null 2>&1 && problems+=("orphan tirion process")
  pgrep -f "pytest" >/dev/null 2>&1 && problems+=("orphan pytest process")
  # 3. events.jsonl valid JSONL and contains a resume event
  if [ "$run" != "-" ] && [ -f "runs/$run/events.jsonl" ]; then
    while IFS= read -r line; do
      echo "$line" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{JSON.parse(s)})' 2>/dev/null || { problems+=("events.jsonl not JSONL"); break; }
    done < "runs/$run/events.jsonl"
    grep -q "\"type\":\"$recover_ev\"" "runs/$run/events.jsonl" || problems+=("no $recover_ev event in runs/$run/events.jsonl")
  fi
  # 4. ledger loadable and caps respected
  if [ -f runs/ledger.json ]; then
    node -e '
      const l = JSON.parse(require("fs").readFileSync("runs/ledger.json","utf8"));
      if (typeof l.run?.prsOpened !== "number" || l.run.prsOpened > 3) { console.error("prsOpened cap"); process.exit(1); }' || problems+=("ledger cap or corrupt ledger")
  else
    problems+=("runs/ledger.json missing after recovery")
  fi
  # 5. no duplicate open PRs on the fork for vigil branches
  fork=$(node -e 'console.log(JSON.parse(require("fs").readFileSync("targets/'"$TARGET"'.json","utf8")).cloneUrl.replace(/\.git$/,""))')
  dup=$(gh pr list -R "$fork" --state all --json headRefName --jq '[.[]|.headRefName|select(startswith("vigil/"))] | group_by(.) | map(select(length>1)) | length')
  [ "$dup" = "0" ] || problems+=("duplicate PRs on fork: $dup")
  if [ ${#problems[@]} -eq 0 ]; then
    echo "PASS $label"; RESULTS+=("PASS $label")
  else
    echo "FAIL $label: ${problems[*]}"; RESULTS+=("FAIL $label: ${problems[*]}"); FAILED=1
  fi
}

echo "=== kill -9 recovery rehearsal: target=$TARGET points=${POINTS[*]} ===" | tee -a "$LOG"

reset_between_points() { # a finished finding would leave nothing to crash on: reset per point
  [ -f runs/ledger.json ] && mv "runs/ledger.json" "runs/ledger.rehearsal-$1.json" 2>/dev/null
  rm -f runs/ledger.json.bak runs/ledger.lock
  if [ -d ".work/$TARGET/_repo/.git" ]; then
    for wt in .work/$TARGET/*/; do
      [ -e "$wt/.git" ] || continue
      case "$(basename "$wt")" in _repo|.venv) continue;; esac
      git -C ".work/$TARGET/_repo" worktree remove --force "${wt%/}" >/dev/null 2>&1
      git -C ".work/$TARGET/_repo" branch -D "vigil/$TARGET/$(basename "$wt")" >/dev/null 2>&1
    done
    git -C ".work/$TARGET/_repo" worktree prune >/dev/null 2>&1
  fi
}

for pt in "${POINTS[@]}"; do
  echo "--- crash point: $pt" | tee -a "$LOG"
  reset_between_points "$pt"
  VIGIL_CRASH_AT="$pt" bin/vigil-run run --target "$TARGET" --once --max-prs 1 --budget-usd 6 >> "$LOG" 2>&1
  code=$?
  if [ $code -ne 137 ] && [ $code -ne 75 ]; then
    echo "  crash did not fire (exit $code) at $pt" | tee -a "$LOG"
    check_invariants "crash:$pt(exit$code)" "-"
    continue
  fi
  echo "  crashed as planned (exit $code); resuming" | tee -a "$LOG"
  env -u VIGIL_CRASH_AT bin/vigil-run resume >> "$LOG" 2>&1
  rcode=$?
  runid=$(ls -t runs/ | grep -E '^[0-9]{4}-' | head -1)
  echo "  resume exit $rcode, run dir $runid" | tee -a "$LOG"
  if grep -q "nothing_to_resume" "$LOG" && ! [ -f runs/ledger.json ]; then
    # A crash before the first durable ledger write leaves nothing to resume. Prove the next fresh
    # run rebuilds state, then check invariants on that run instead (it starts, it does not resume).
    echo "  nothing durable yet: proving a fresh run rebuilds" | tee -a "$LOG"
    bin/vigil-run run --target "$TARGET" --once --max-prs 1 --budget-usd 6 >> "$LOG" 2>&1
    rcode=$?
    runid=$(ls -t runs/ | grep -E '^[0-9]{4}-' | head -1)
    echo "  fresh run exit $rcode, run dir $runid" | tee -a "$LOG"
    check_invariants "fresh-rebuild-after:$pt" "$runid" "run.started"
  else
    check_invariants "resume-after:$pt" "$runid"
  fi
done

echo
echo "=== rehearsal summary ===" | tee -a "$LOG"
printf '%s\n' "${RESULTS[@]}"
exit $FAILED
