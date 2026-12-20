#!/usr/bin/env bash
# Pull-the-plug test: runs the real worker against a seeded sample repo (mock GitHub/SonarQube, fake Tirion), SIGKILLs the
# whole process group (worker AND its Gatekeeper child) mid-verification, restarts, and asserts the architecture.md
# section 6 properties. One command: scripts/crash-test.sh   (KILL_AT_RUN=6 to change the kill point, KEEP=1 to keep the workdir)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
KILL_AT="${KILL_AT_RUN:-6}"
TIMEOUT="${CRASH_TEST_TIMEOUT:-280}"
WORK="$(mktemp -d)"
MOCK_PID=""
cleanup() {
  for f in "$WORK"/w1.pid "$WORK"/w2.pid; do [ -s "$f" ] && kill -9 -- "-$(cat "$f")" 2>/dev/null || true; done
  [ -n "$MOCK_PID" ] && kill "$MOCK_PID" 2>/dev/null || true
  if [ "${KEEP:-0}" = "1" ]; then echo "workdir kept: $WORK"; else rm -rf "$WORK"; fi
}
trap cleanup EXIT
cd "$ROOT"

echo "== seeding sample repo, origin remote, mock services"
"$ROOT/scripts/seed-flakes.sh" "$WORK/sample" >/dev/null
git init -q --bare "$WORK/origin.git"
git -C "$WORK/sample" remote add origin "$WORK/origin.git"
git -C "$WORK/sample" push -q origin main
node "$ROOT/tests/fixtures/mock-services.ts" --repo "$WORK/sample" --port-file "$WORK/port" --state-file "$WORK/mock-state.json" --project sample &
MOCK_PID=$!
for _ in $(seq 1 50); do [ -s "$WORK/port" ] && break; sleep 0.1; done
PORT="$(cat "$WORK/port")"

export RUNS_DIR="$WORK/runs" TARGET_REPO_PATH="$WORK/sample" GITHUB_REPO=owner/sample GITHUB_TOKEN=mock \
  GITHUB_API_URL="http://127.0.0.1:$PORT" SONAR_HOST_URL="http://127.0.0.1:$PORT" SONAR_TOKEN=mock SONAR_PROJECT_KEY=sample \
  TIRION_BIN="$ROOT/tests/fixtures/fake-tirion.mjs" FAKE_TIRION_LOG="$WORK/tirion.log" \
  TEST_COMMAND='./node_modules/.bin/vitest run --reporter=json' MAX_FIXES_PER_NIGHT=8 DRY_RUN=false DISCORD_WEBHOOK_URL=

start_worker() { # own session + process group, so one kill -9 takes out the worker and the Gatekeeper it spawned
  rm -f "$WORK/$1.pid" "$WORK/$1.rc"
  ( setsid bash -c 'echo $$ > "$1.pid"; node src/index.ts --once > "$1.log" 2>&1; echo $? > "$1.rc"' _ "$WORK/$1" ) &
  for _ in $(seq 1 50); do [ -s "$WORK/$1.pid" ] && break; sleep 0.1; done
}

echo "== run 1: waiting for a verification run $KILL_AT checkpoint, then SIGKILL"
start_worker w1
VICTIM_FILE=""
deadline=$((SECONDS + TIMEOUT))
while [ $SECONDS -lt $deadline ]; do
  VICTIM_FILE="$(ls "$WORK"/runs/checkpoints/*/*-verify-"$KILL_AT".json 2>/dev/null | head -1 || true)"
  [ -n "$VICTIM_FILE" ] && break
  if [ -f "$WORK/w1.rc" ]; then echo "FAIL: worker finished before reaching verification run $KILL_AT"; tail -20 "$WORK/w1.log"; exit 1; fi
  sleep 0.05
done
[ -n "$VICTIM_FILE" ] || { echo "FAIL: timed out waiting for verification run $KILL_AT"; tail -20 "$WORK/w1.log"; exit 1; }
VICTIM="$(basename "$(dirname "$VICTIM_FILE")")"
kill -9 -- "-$(cat "$WORK/w1.pid")"
sleep 1
echo "== SIGKILLed process group $(cat "$WORK/w1.pid"); victim item ${VICTIM:0:8}"
node "$ROOT/tests/fixtures/crash-assert.ts" snapshot "$WORK/runs" "$VICTIM" "$WORK/snap.json" "$WORK/tirion.log" "$WORK/mock-state.json"

echo "== run 2: restart the same command"
start_worker w2
deadline=$((SECONDS + TIMEOUT))
while [ ! -f "$WORK/w2.rc" ] && [ $SECONDS -lt $deadline ]; do sleep 0.5; done
[ -f "$WORK/w2.rc" ] || { echo "FAIL: restarted worker did not finish within ${TIMEOUT}s"; tail -20 "$WORK/w2.log"; exit 1; }
[ "$(cat "$WORK/w2.rc")" = "0" ] || { echo "FAIL: restarted worker exited $(cat "$WORK/w2.rc")"; tail -30 "$WORK/w2.log"; exit 1; }
grep -q RESUMED "$WORK/w2.log" || { echo "FAIL: second run did not report RESUMED"; exit 1; }

echo "== assertions"
node "$ROOT/scripts/verify-ledger.ts" "$WORK/runs/ledger.jsonl"
if node "$ROOT/tests/fixtures/crash-assert.ts" verify "$WORK/runs" "$VICTIM" "$WORK/snap.json" "$WORK/tirion.log" "$WORK/mock-state.json"; then
  echo; echo "CRASH TEST PASSED"
else
  echo; echo "CRASH TEST FAILED"; echo "--- run 2 log tail"; tail -25 "$WORK/w2.log"; exit 1
fi
