#!/usr/bin/env bash
# ai-gw · tools/live-check.sh — one real round-trip against gemini.google.com.
#
# This is the post-build-loop verification from README (§11차 종료 후 실브라우저
# 왕복 1회 검증), scripted so it is one command and leaves evidence:
#
#   tools/live-check.sh                 # use the existing daemon/socket
#   tools/live-check.sh --start-daemon  # start the daemon first (this launches Chrome)
#   tools/live-check.sh --prompt "..." --timeout 300 --out /tmp/x.md
#
# It never starts Chrome unless --start-daemon is passed, and it refuses to run
# while a build loop says it is still using the same profile.
set -uo pipefail

HERE="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)"
ROOT="$(cd -P "$HERE/.." >/dev/null 2>&1 && pwd)"
STATE_DIR="${AI_GW_STATE_DIR:-/workspace/pickle-ultra/.state}"
# The daemon defaults its profile to <its own bin>/profile when this is unset,
# which is a *different, signed-out* profile: the app then paints the signed-out
# composer and every run ends F-MODEL/mode_button_missing. pickle-ultra's own
# config (bin/pu-config.sh) resolves it to <state-dir>/profile; do the same here.
PROFILE_DIR="${PICKLE_ULTRA_PROFILE:-$STATE_DIR/profile}"
START_DAEMON=0
PROMPT='한 문장으로 자기소개만 해줘. 인사말이나 덧붙이는 말 없이 본문만.'
TIMEOUT=300
OUT="/tmp/ai-gw-live-$(date +%Y%m%d-%H%M%S).md"

while [ $# -gt 0 ]; do
  case "$1" in
    --start-daemon) START_DAEMON=1; shift ;;
    --prompt) PROMPT="${2:-}"; shift 2 ;;
    --timeout) TIMEOUT="${2:-300}"; shift 2 ;;
    --out) OUT="${2:-$OUT}"; shift 2 ;;
    --state-dir) STATE_DIR="${2:-$STATE_DIR}"; PROFILE_DIR="${PICKLE_ULTRA_PROFILE:-$STATE_DIR/profile}"; shift 2 ;;
    -h|--help) sed -n '2,15p' "$0"; exit 0 ;;
    *) echo "live-check: unknown argument $1" >&2; exit 2 ;;
  esac
done

echo "== state dir: $STATE_DIR"
echo "== profile:   $PROFILE_DIR"
# The build-loop guard only applies to the profiles that loop uses; a gateway
# pointed at its own profile is none of the loop's business.
case "$STATE_DIR" in
  /workspace/pickle-ultra/.state*)
    if grep -q '"state"[[:space:]]*:[[:space:]]*"running"' \
         "/workspace/handoffs/🔨-pickle-ultra-무한-빌드-루프-11차/meta.json" 2>/dev/null; then
      echo "!! 11차 빌드 루프가 아직 running 입니다. 같은 프로필/소켓을 동시에 쓰면 안 됩니다."
      echo "   meta.json: /workspace/handoffs/🔨-pickle-ultra-무한-빌드-루프-11차/meta.json"
      exit 3
    fi
    ;;
esac

start_daemon() {
  echo "== 데몬이 없어 기동합니다 (이 단계에서만 Chrome이 뜹니다)"
  PICKLE_ULTRA_STATE_DIR="$STATE_DIR" PICKLE_ULTRA_PROFILE="$PROFILE_DIR" \
    node /workspace/pickle-ultra/bin/cdp-client.mjs --status >/dev/null 2>&1 || true
  # cdp-client waits ~15s for the socket; a cold Chrome on this container can
  # take a little longer, and a socket that shows up late is not a failure.
  for _ in $(seq 1 40); do [ -S "$STATE_DIR/cdp-daemon.sock" ] && break; sleep 0.5; done
  if [ ! -S "$STATE_DIR/cdp-daemon.sock" ]; then
    # A daemon left behind as a stale socket file looks "present" to a plain
    # -S test while nothing answers: start the daemon itself and give it its
    # own window (README §운영).
    echo "== cdp-client 자동 기동이 소켓을 못 만들었습니다 — 데몬을 직접 띄웁니다"
    PICKLE_ULTRA_STATE_DIR="$STATE_DIR" PICKLE_ULTRA_PROFILE="$PROFILE_DIR" \
      nohup node /workspace/pickle-ultra/bin/cdp-daemon.mjs \
      >>"$STATE_DIR/cdp-daemon.log" 2>&1 &
    for _ in $(seq 1 60); do [ -S "$STATE_DIR/cdp-daemon.sock" ] && break; sleep 0.5; done
  fi
}

# A socket file that outlived its daemon answers nothing, so the decision comes
# from doctor (which talks to the daemon), not from the file's presence.
if [ "$START_DAEMON" = "1" ]; then
  if ! "$ROOT/bin/ai-gw" doctor --state-dir "$STATE_DIR" >/dev/null 2>&1; then
    start_daemon
  fi
elif [ ! -S "$STATE_DIR/cdp-daemon.sock" ]; then
  echo "!! CDP 데몬 소켓이 없습니다: $STATE_DIR/cdp-daemon.sock"
  echo "   감독자가 데몬을 띄운 뒤 다시 실행하거나, Chrome 기동을 의도했다면 --start-daemon 을 주세요."
  exit 13
fi

echo "== doctor"
"$ROOT/bin/ai-gw" doctor --state-dir "$STATE_DIR"
DOC=$?
if [ "$DOC" -ne 0 ]; then
  echo "!! doctor 실패 (exit=$DOC). 위 check 줄에서 daemon/chrome/daemon-contract/상태 디렉터리를 확인하세요."
  exit "$DOC"
fi

echo "== ask (모드 고정 + 왕복 1회)"
"$ROOT/bin/ai-gw" ask --state-dir "$STATE_DIR" --timeout "$TIMEOUT" -p "$PROMPT" -o "$OUT" --json > "$OUT.json" 2>&1
RC=$?
cat "$OUT.json"
echo "== out: $OUT"
if [ -s "$OUT" ]; then
  echo "== saved $(wc -c < "$OUT") bytes; first lines:"
  sed -n '1,12p' "$OUT"
else
  echo "!! 답변 파일이 비어 있습니다"
fi

if [ "$RC" -eq 0 ]; then
  echo "== LIVE CHECK: ok"
else
  echo "== LIVE CHECK: 실패 (exit=$RC)"
  echo "   F-MODEL + detail.blocker 가 있으면 그 요소가 모드 버튼을 가리고 있는 것입니다"
  echo "   (예: condensed-tos-disclaimer 약관 배너) — 사람이 그 화면을 확인해야 합니다."
  echo "   F-AUTH 면 그 프로필에서 gemini.google.com/app 로그인 후 재시도합니다."
fi
exit "$RC"
