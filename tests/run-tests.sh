#!/usr/bin/env bash
# ai-gw · tests/run-tests.sh — the whole suite, no browser required.
#
# What "no browser" means here: nothing in this script starts Chrome, talks to
# gemini.google.com, or touches /workspace/pickle-ultra. The socket protocol is
# exercised against tests/mock-daemon.mjs, the page functions against
# tests/fake-dom.mjs, and the CLI as a real child process.
#
# usage: tests/run-tests.sh [--list] [--only name[,name]]
set -uo pipefail

HERE="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)"
ROOT="$(cd -P "$HERE/.." >/dev/null 2>&1 && pwd)"

find_node() {
  if [ -n "${AI_GW_NODE:-}" ] && [ -x "${AI_GW_NODE}" ]; then printf '%s\n' "$AI_GW_NODE"; return 0; fi
  if command -v node >/dev/null 2>&1; then command -v node; return 0; fi
  local c
  for c in \
    /workspace/.tmp/node10/node-v22.23.5-linux-x64/bin/node \
    /workspace/.tmp/node/node/bin/node \
    "$ROOT/.runtime/bin/node" \
    /usr/local/bin/node /usr/bin/node; do
    if [ -x "$c" ]; then printf '%s\n' "$c"; return 0; fi
  done
  for c in /workspace/.tmp/node*/node-*/bin/node; do
    if [ -x "$c" ]; then printf '%s\n' "$c"; return 0; fi
  done
  return 1
}

NODE="$(find_node || true)"
if [ -z "${NODE:-}" ]; then
  echo "run-tests: no node runtime found (set AI_GW_NODE)" >&2
  exit 17
fi

SUITES=(mode dom2md serialize extract lock contract args bridge integration notes compat consent reask netpost budget chat-cleanup)
ONLY=""

while [ $# -gt 0 ]; do
  case "$1" in
    --list) printf '%s\n' "${SUITES[@]}"; exit 0 ;;
    --only) ONLY="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "run-tests: unknown argument $1" >&2; exit 2 ;;
  esac
done

TOTAL_PASS=0
TOTAL_FAIL=0
SUITE_FAIL=0
FAILED_SUITES=()

bump() { # file-with-output
  local f="$1"
  local p fcount
  p=$(grep -c '^PASS ' "$f" 2>/dev/null || true)
  fcount=$(grep -c '^FAIL ' "$f" 2>/dev/null || true)
  TOTAL_PASS=$((TOTAL_PASS + ${p:-0}))
  TOTAL_FAIL=$((TOTAL_FAIL + ${fcount:-0}))
}

run_suite() { # name
  local name="$1"
  local file="$ROOT/tests/$name.test.mjs"
  echo ""
  echo "===== $name ====="
  if [ ! -f "$file" ]; then
    echo "FAIL suite:$name — missing $file"
    TOTAL_FAIL=$((TOTAL_FAIL + 1))
    SUITE_FAIL=$((SUITE_FAIL + 1))
    FAILED_SUITES+=("$name")
    return
  fi
  local out rc
  out="$(mktemp "${TMPDIR:-/tmp}/ai-gw-suite-XXXXXX")"
  "$NODE" "$file" 2>&1 | tee "$out"
  rc=${PIPESTATUS[0]}
  bump "$out"
  if [ "$rc" -ne 0 ]; then
    SUITE_FAIL=$((SUITE_FAIL + 1))
    FAILED_SUITES+=("$name")
    echo "FAIL suite:$name exit=$rc"
  fi
  rm -f "$out"
}

echo "ai-gw tests — node $("$NODE" -v), root $ROOT"

# --- static ---------------------------------------------------------------
echo ""
echo "===== static ====="
STATIC_PASS=0
STATIC_FAIL=0
check() { # label command...
  local label="$1"; shift
  if "$@" >/dev/null 2>&1; then
    echo "PASS static:$label"
    STATIC_PASS=$((STATIC_PASS + 1))
  else
    echo "FAIL static:$label"
    STATIC_FAIL=$((STATIC_FAIL + 1))
  fi
}

check "bash-n:bin/ai-gw" bash -n "$ROOT/bin/ai-gw"
check "bash-n:run-tests" bash -n "$ROOT/tests/run-tests.sh"

shopt -s nullglob
MJS=("$ROOT"/lib/*.mjs "$ROOT"/adapters/*.mjs "$ROOT"/bin/ai-gw.mjs "$ROOT"/tests/*.mjs "$ROOT"/tests/lib/*.mjs)
shopt -u nullglob
for f in "${MJS[@]}"; do
  check "node-check:$(basename "$f")" "$NODE" --check "$f"
done

TOTAL_PASS=$((TOTAL_PASS + STATIC_PASS))
TOTAL_FAIL=$((TOTAL_FAIL + STATIC_FAIL))

# --- suites ---------------------------------------------------------------
for s in "${SUITES[@]}"; do
  if [ -n "$ONLY" ]; then
    case ",$ONLY," in
      *",$s,"*) ;;
      *) continue ;;
    esac
  fi
  run_suite "$s"
done

echo ""
echo "=================================================="
echo "ai-gw test summary: PASS=$TOTAL_PASS FAIL=$TOTAL_FAIL suites_failed=$SUITE_FAIL"
if [ "$SUITE_FAIL" -ne 0 ]; then
  echo "failed suites: ${FAILED_SUITES[*]}"
fi
echo "=================================================="

if [ "$TOTAL_FAIL" -ne 0 ] || [ "$SUITE_FAIL" -ne 0 ]; then
  exit 1
fi
exit 0
