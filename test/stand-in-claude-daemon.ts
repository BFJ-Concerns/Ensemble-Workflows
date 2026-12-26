/**
 * The daemon commands of the Claude CLI the suite fixture uses, over a real
 * process: `daemon run` is a foreground process that logs its start, serves
 * until SIGTERM and logs its shutdown, and `daemon status` reports its pid
 * while it lives. A `refuse-start` file in the home makes `daemon run` fail.
 */
export const standInClaude = `#!/bin/sh
home="$CLAUDE_CONFIG_DIR"
case "$*" in
  --version) printf '2.1.322 (Claude Code)\\n' ;;
  "daemon status")
    pid=$(cat "$home/daemon.pid" 2>/dev/null)
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      printf 'pid:     %s\\n' "$pid"
    else
      printf 'not running\\n'
      exit 1
    fi ;;
  "daemon run")
    [ -e "$home/refuse-start" ] && exit 3
    printf '[now] [supervisor] daemon start version=2.1.322 pid=%s origin=foreground\\n' "$$" >> "$home/daemon.log"
    printf '%s' "$$" > "$home/daemon.pid"
    trap 'printf "[now] [supervisor] shutting down (cause=signal, uptime=1s, leases=0, live_workers=0)\\n" >> "$home/daemon.log"; exit 0' TERM
    while :; do sleep 0.05; done ;;
esac
`;
