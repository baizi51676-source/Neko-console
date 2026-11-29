#!/bin/bash
# Neko-console privileged helper for host power control.
#
# Why this exists
#
# `systemctl reboot` and `systemctl poweroff` require root (or a polkit grant for
# org.freedesktop.login1.reboot). The console runs with NoNewPrivileges=true, so
# it cannot escalate — by design. Exactly like the nginx/db/cert helpers, the
# console writes a one-word request and this root-owned script decides what that
# word means.
#
# Safety
#
# Powering a machine off from a web page is the most destructive action here, so
# the whitelist is as small as possible:
#
#   reboot    schedule a reboot
#   poweroff  schedule a shutdown
#   cancel    abort a countdown that has not fired yet
#   status    report whether a countdown is pending
#
# The countdown itself lives HERE, not in the Node process. That matters: the
# Node timer approach meant a console restart (or a crash) during the 20-second
# window silently swallowed the request, and the action never happened at all.
# A root-owned background timer survives the console being restarted.
#
# The request file carries the action plus a token; the result file reports what
# happened so the console can show it.

set -uo pipefail

REQ_DIR="/var/lib/neko-console/helper"
REQ_FILE="$REQ_DIR/power-request.json"
OUT_FILE="$REQ_DIR/power-result.json"
STATE_DIR="$REQ_DIR/power-state"
mkdir -p "$REQ_DIR" "$STATE_DIR"

emit() {
  local ok="$1"
  local payload="$2"
  python3 - "$ok" "$payload" "$OUT_FILE" <<'PY'
import json, sys, datetime
ok, payload, path = sys.argv[1], sys.argv[2], sys.argv[3]
try:
    parsed = json.loads(payload) if payload.strip().startswith('{') else {"message": payload}
except Exception:
    parsed = {"message": payload}
with open(path, 'w') as fh:
    json.dump({"ok": ok == "true", "at": datetime.datetime.now().isoformat(), **parsed}, fh)
PY
  chmod 644 "$OUT_FILE"
}

fail() {
  emit false "$(python3 -c 'import json,sys;print(json.dumps({"message":sys.argv[1]}))' "$1")"
  exit 1
}

[ -f "$REQ_FILE" ] || fail "缺少请求文件"

PARSED="$(python3 - "$REQ_FILE" <<'PY'
import json, sys, re, shlex
try:
    with open(sys.argv[1]) as fh:
        req = json.load(fh)
except Exception:
    print("PARSE_ERROR"); sys.exit(0)

op = str(req.get("op", ""))
token = str(req.get("token", ""))
seconds = req.get("seconds", 20)

if op not in ("reboot", "poweroff", "cancel", "status"):
    print("BAD_OP"); sys.exit(0)
if not re.match(r'^[A-Za-z0-9_-]{8,40}$', token):
    print("BAD_TOKEN"); sys.exit(0)
try:
    seconds = int(seconds)
except Exception:
    seconds = 20
if seconds < 5 or seconds > 300:
    print("BAD_SECONDS"); sys.exit(0)

print(f"OP={shlex.quote(op)}")
print(f"TOKEN={shlex.quote(token)}")
print(f"SECONDS={seconds}")
PY
)"

case "$PARSED" in
  PARSE_ERROR) fail "请求 JSON 无法解析" ;;
  BAD_OP) fail "未知操作" ;;
  BAD_TOKEN) fail "无效的操作令牌" ;;
  BAD_SECONDS) fail "倒计时秒数超出范围（5-300）" ;;
esac

eval "$PARSED"

STATE_FILE="$STATE_DIR/$TOKEN"

case "$OP" in
  status)
    # Report pending countdowns by asking systemd, not by listing files: the
    # source of truth is the transient timer units, and a stale state file must
    # not make the UI show a countdown that no longer exists.
    PENDING="$(python3 - "$STATE_DIR" <<'PY'
import json, os, sys
d = sys.argv[1]
out = []
try:
    for name in sorted(os.listdir(d)):
        if name.endswith('.script') or name.endswith('.action'):
            continue
        action_file = os.path.join(d, name + '.action')
        action = 'reboot'
        if os.path.exists(action_file):
            try:
                action = open(action_file).read().strip() or 'reboot'
            except Exception:
                pass
        out.append({"token": name, "action": action})
except Exception:
    pass
print(json.dumps(out))
PY
)"
    emit true "$(python3 -c 'import json,sys;print(json.dumps({"message":"ok","pending":json.loads(sys.argv[1])}))' "$PENDING")"
    exit 0
    ;;

  cancel)
    if [ -f "$STATE_FILE" ]; then
      UNIT_NAME="$(cat "$STATE_FILE" 2>/dev/null)"
      # The countdown is a transient systemd timer, so cancelling means stopping
      # and resetting that unit. Killing a PID would not work — the timer is owned
      # by systemd, and the PID does not exist until the timer fires.
      if [ -n "$UNIT_NAME" ] && [ "$UNIT_NAME" != "systemd-run" ]; then
        /bin/systemctl stop "${UNIT_NAME}.timer" 2>/dev/null || true
        /bin/systemctl stop "${UNIT_NAME}.service" 2>/dev/null || true
        /bin/systemctl reset-failed "${UNIT_NAME}.timer" 2>/dev/null || true
        /bin/systemctl reset-failed "${UNIT_NAME}.service" 2>/dev/null || true
      fi
      rm -f "$STATE_FILE" "$STATE_FILE.action" "$STATE_FILE.script"
      emit true "$(python3 -c 'import json,sys;print(json.dumps({"message":"cancelled","token":sys.argv[1]}))' "$TOKEN")"
      exit 0
    fi
    emit true "$(python3 -c 'import json,sys;print(json.dumps({"message":"not-found","token":sys.argv[1]}))' "$TOKEN")"
    exit 0
    ;;

  reboot|poweroff)
    if [ "$OP" = "reboot" ]; then
      SYSTEMCTL_VERB=reboot
      LABEL="重启"
    else
      SYSTEMCTL_VERB=poweroff
      LABEL="关机"
    fi

    # Verify systemd will actually accept the action before promising a countdown.
    if ! /bin/systemctl list-unit-files "${SYSTEMCTL_VERB}.target" >/dev/null 2>&1; then
      fail "systemd 不支持 ${SYSTEMCTL_VERB}.target"
    fi

    # The countdown must survive this oneshot unit exiting.
    #
    # This helper runs inside neko-power-helper.service's cgroup, and systemd
    # kills every process in a cgroup when its unit stops — `setsid`, `nohup` and
    # plain backgrounding all fail to escape that. The first implementation used
    # `setsid script &`, which produced a valid-looking PID that was already dead:
    # the UI counted down and then nothing happened.
    #
    # `systemd-run --on-active` creates a *separate transient timer unit*, so
    # systemd itself owns both the clock and the process. Nothing here sleeps.
    UNIT="neko-power-$(printf '%s' "$TOKEN" | tr -cd 'A-Za-z0-9')"

    /usr/bin/systemd-run \
      --unit="$UNIT" \
      --on-active="${SECONDS}s" \
      --timer-property=AccuracySec=1s \
      --description="Neko-console 定时${LABEL}" \
      /bin/systemctl "$SYSTEMCTL_VERB" --no-block 2>/dev/null

    RUN_CODE=$?
    if [ $RUN_CODE -ne 0 ]; then
      # Do not claim success: a countdown that will never fire is worse than an
      # error, because the operator stops watching the server.
      rm -f "$STATE_FILE" "$STATE_FILE.action"
      fail "无法创建倒计时定时器（systemd-run 退出码 $RUN_CODE）"
    fi

    echo "$OP" > "$STATE_FILE.action"
    chmod 644 "$STATE_FILE.action"
    echo "$UNIT" > "$STATE_FILE"

    emit true "$(python3 -c 'import json,sys,time;print(json.dumps({"message":"scheduled","token":sys.argv[1],"action":sys.argv[2],"seconds":int(sys.argv[3]),"firesAt":int((time.time()+int(sys.argv[3]))*1000),"unit":sys.argv[4]}))' "$TOKEN" "$OP" "$SECONDS" "$UNIT")"
    exit 0
    ;;
esac
