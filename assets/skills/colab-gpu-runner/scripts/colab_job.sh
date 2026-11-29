#!/usr/bin/env bash
# Unattended Colab job helpers. Every subcommand is scoped to one --config state
# file, so parallel agents never see or stop each other's VMs.
set -euo pipefail

die() { echo "colab_job: $*" >&2; exit 1; }
[ $# -ge 2 ] || die "usage: colab_job.sh <preflight|grab|fuse|spawn|tail|tunnel|teardown> <config> [args]"
cmd=$1 config=$2; shift 2
case "$config" in /*) ;; *) die "config must be an absolute path" ;; esac
C=(colab --config "$config")

own_sessions() {
  [ -s "$config" ] || return 0
  python3 -I -c 'import json,sys; print("\n".join(json.load(open(sys.argv[1]))))' "$config"
}

case "$cmd" in
preflight)
  # whoami never opens a browser; a failure means the cached sign-in is gone and
  # only a human can restore it, so stop instead of letting a later command prompt.
  "${C[@]}" whoami </dev/null >/dev/null 2>&1 || { echo "AUTH_MISSING: a human must run 'colab usage' once to sign in" >&2; exit 3; }
  "${C[@]}" usage </dev/null
  "${C[@]}" sessions </dev/null
  ;;

grab)
  # grab <name> <gpu>...: try each GPU in order until one is assigned.
  # Suffix +hm requests the high-RAM shape (A100+hm is the 80 GB A100).
  [ $# -ge 2 ] || die "usage: grab <config> <name> <gpu>..."
  name=$1; shift
  deadline=$(( $(date +%s) + ${GRAB_MAX_MINUTES:-30} * 60 ))
  while :; do
    for gpu in "$@"; do
      # Without RETRIES=0 each failed attempt blocks about 3 minutes.
      flags=(--gpu "${gpu%+hm}"); [ "$gpu" = "${gpu%+hm}" ] || flags+=(--high-mem)
      if COLAB_CLI_ASSIGN_RETRIES=0 "${C[@]}" new -s "$name" "${flags[@]}" </dev/null; then
        echo "GRABBED $gpu"; exit 0
      fi
    done
    [ "$(date +%s)" -lt "$deadline" ] || { echo "GRAB_TIMEOUT: none of $* assigned" >&2; exit 4; }
    sleep 30
  done
  ;;

fuse)
  # fuse <minutes>: an agent-independent watchdog that stops this config's VMs at
  # the deadline even if the agent session dies.
  minutes=${1:?usage: fuse <config> <minutes>}
  nohup bash -c '
    sleep $(( $2 * 60 ))
    for n in $(python3 -I -c "import json,sys; print(\"\n\".join(json.load(open(sys.argv[1]))))" "$1" 2>/dev/null); do
      colab --config "$1" stop -s "$n" </dev/null
    done
    echo "FUSE_FIRED $(date -u +%FT%TZ)"
  ' fuse "$config" "$minutes" >"$config.fuse.log" 2>&1 &
  echo $! >"$config.fuse.pid"
  echo "FUSE_ARMED pid=$! minutes=$minutes"
  ;;

spawn)
  # spawn <name> <remote-script> <remote-log> [KEY=VALUE...]: start a remote .sh (bash)
  # or .py (python3) script detached from the kernel, so `colab exec` returns at once and nothing dies
  # on disconnect. KEY=VALUE pairs reach the script's environment via the kernel.
  [ $# -ge 3 ] || die "usage: spawn <config> <name> <remote-script> <remote-log> [KEY=VALUE...]"
  name=$1 script=$2 log=$3; shift 3
  envs=(--env "JOB_SCRIPT=$script" --env "JOB_LOG=$log") keys=""
  for kv in "$@"; do envs+=(--env "$kv"); keys+="${kv%%=*},"; done
  envs+=(--env "JOB_KEYS=$keys")
  "${C[@]}" exec -s "$name" "${envs[@]}" <<'PY'
import os, subprocess
# --env writes into the persistent kernel; hand the values to this child only and
# drop them from the kernel, so a later spawn that omits a key cannot inherit a stale value.
job = {k: os.environ.pop(k) for k in ("JOB_SCRIPT", "JOB_LOG", "JOB_KEYS")}
env = dict(os.environ)
for k in filter(None, job["JOB_KEYS"].split(",")):
    os.environ.pop(k, None)
script, log = job["JOB_SCRIPT"], job["JOB_LOG"]
p = subprocess.Popen(["python3" if script.endswith(".py") else "bash", script], env=env,
                     stdout=open(log, "ab"), stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                     start_new_session=True)
open(log + ".pid", "w").write(str(p.pid))
print("SPAWNED", p.pid)
PY
  ;;

tail)
  # tail <name> <remote-log> [lines]: print the log tail and whether the job still runs.
  [ $# -ge 2 ] || die "usage: tail <config> <name> <remote-log> [lines]"
  "${C[@]}" exec -s "$1" --env "JOB_LOG=$2" --env "LINES=${3:-30}" <<'PY'
import os, pathlib
log, lines = pathlib.Path(os.environ.pop("JOB_LOG")), int(os.environ.pop("LINES"))
print("\n".join(log.read_text(errors="replace").splitlines()[-lines:]) if log.exists() else "NO_LOG")
pidfile = pathlib.Path(str(log) + ".pid")
running = False
if pidfile.exists():
    pid = int(pidfile.read_text())
    try:
        # The job is this kernel's child: reap it if finished, or it lingers as a zombie.
        running = os.waitpid(pid, os.WNOHANG)[0] == 0
    except ChildProcessError:
        try:
            os.kill(pid, 0)
            running = True
        except ProcessLookupError:
            pass
print("JOB_RUNNING" if running else "JOB_EXITED")
PY
  ;;

tunnel)
  # tunnel <name> <local-port> <remote-port>: forward a VM port to 127.0.0.1 here.
  [ $# -eq 3 ] || die "usage: tunnel <config> <name> <local-port> <remote-port>"
  ssh -N -L "127.0.0.1:$2:127.0.0.1:$3" \
    -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 \
    -o ProxyCommand="colab --config $config ssh --proxy-mode -s $1" \
    root@colab >"$config.tunnel.$2.log" 2>&1 </dev/null &
  pid=$!
  echo $pid >"$config.tunnel.$2.pid"
  for _ in $(seq 1 30); do
    if nc -z 127.0.0.1 "$2" 2>/dev/null; then echo "TUNNEL_UP 127.0.0.1:$2 pid=$pid"; exit 0; fi
    kill -0 $pid 2>/dev/null || { cat "$config.tunnel.$2.log" >&2; die "tunnel exited early"; }
    sleep 1
  done
  die "tunnel not listening after 30 s (see $config.tunnel.$2.log)"
  ;;

teardown)
  for n in $(own_sessions); do "${C[@]}" stop -s "$n" </dev/null || echo "STOP_FAILED $n" >&2; done
  for f in "$config".tunnel.*.pid; do
    [ -f "$f" ] && { kill "$(cat "$f")" 2>/dev/null || true; rm -f "$f"; }
  done
  "${C[@]}" sessions </dev/null
  # Keep the fuse armed until the task config confirms that no sessions remain.
  remaining=$(own_sessions) || { echo "TEARDOWN_INCOMPLETE: unable to read sessions" >&2; exit 5; }
  if [ -n "$remaining" ]; then
    printf 'TEARDOWN_INCOMPLETE: %s\n' "${remaining//$'\n'/ }" >&2
    exit 5
  fi
  f="$config.fuse.pid"
  if [ -f "$f" ]; then
    kill "$(cat "$f")" 2>/dev/null || true
    rm -f "$f"
  fi
  echo "TEARDOWN_OK $(date -u +%FT%TZ) — recheck 'colab usage' in about 10 minutes; billing lags"
  ;;

*) die "unknown subcommand: $cmd" ;;
esac
