#!/usr/bin/env bash
# One command: install openclaw-team on this host. It needs openclaw-token-guard next to it (asked for if missing).
#   ./install.sh          show every change, ask, then apply and verify
#   ./install.sh --yes    the same without the question
# Read "Before you install" in the README first: this is a real team's setup and it changes a lot on the host.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
YES=""
case "${1:-}" in
  -h|--help) sed -n 2,5p "$0"; exit 0 ;;
  --yes|-y) YES=--yes ;;
  "") ;;
  *) echo "unknown option: $1 (see --help)"; exit 2 ;;
esac
say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
command -v python3 >/dev/null || { echo "Python 3.11 or newer is needed: install it and run this again."; exit 1; }
python3 -c 'import sys; sys.exit(sys.version_info < (3, 11))' || { echo "Python 3.11 or newer is needed (found $(python3 -V 2>&1)): the team's tools use tomllib."; exit 1; }
if ! command -v openclaw >/dev/null && [ ! -x "$HOME/.openclaw/bin/openclaw" ]; then
  echo "OpenClaw is not installed. Install it first:"
  echo "  curl -fsSL https://openclaw.ai/install.sh | bash"
  echo "(or use the installer in https://github.com/farhadjafari385/openclaw-village, which installs OpenClaw and all three repos)"
  exit 1
fi
if [ "$HERE" != "$HOME/openclaw-team" ]; then
  echo "Note: the timers this installs run $HOME/openclaw-team/bin/team, but this copy is in $HERE."
  echo "      Move or clone it to ~/openclaw-team first, or the timers will point at a missing file."
  [ -n "$YES" ] && exit 1
  read -r -p "Continue anyway? [y/N] " a || a=""
  [[ $a == [yY]* ]] || exit 1
fi
GUARD="$HOME/openclaw-token-guard"
if [ ! -f "$GUARD/plugin/index.js" ]; then
  echo "The team needs the token guard at $GUARD (its plugin enforces the rules)."
  if [ -z "$YES" ]; then
    read -r -p "Clone https://github.com/farhadjafari385/openclaw-token-guard there now? [y/N] " a || a=""
    [[ $a == [yY]* ]] || { echo "Clone it yourself, then run ./install.sh again."; exit 1; }
  fi
  GIT_TERMINAL_PROMPT=0 git clone -q https://github.com/farhadjafari385/openclaw-token-guard.git "$GUARD"
fi
# The same place lib/teamlib.py looks: ~/.config/openclaw-team (or $XDG_CONFIG_HOME/openclaw-team).
CONF="${XDG_CONFIG_HOME:-$HOME/.config}/openclaw-team"
mkdir -p "$CONF"
if [ ! -f "$CONF/private.toml" ] && [ ! -f "$HERE/private.toml" ]; then
  cp "$HERE/private.example.toml" "$CONF/private.toml"
  chmod 600 "$CONF/private.toml"
  say "Created $CONF/private.toml"
  echo "Fill in your own values (bot names, ids, paths), then run ./install.sh again."
  echo "Also edit projects.toml, facts.md and owner.md: they describe the original team's projects, not yours (README: Before you install)."
  exit 0
fi
if cmp -s "$HERE/private.example.toml" "$CONF/private.toml" 2>/dev/null; then
  echo "$CONF/private.toml still holds the example values. Fill in your own, then run ./install.sh again."
  exit 1
fi
say "1/3  What will change (nothing is written yet)"
"$HERE/bin/team" apply --dry-run
if [ -z "$YES" ]; then
  read -r -p "Apply these changes? [y/N] " a || a=""
  [[ $a == [yY]* ]] || { echo "Nothing changed."; exit 0; }
fi
say "2/3  Installing (a backup is taken first)"
"$HERE/bin/team" apply
say "3/3  Restart, then check"
echo "The new rules load when the gateway restarts. When no task is running:"
echo "  systemctl --user restart openclaw-gateway && $HERE/bin/team verify"
say "Done. Daily budget: bin/team pace status · change limits: bin/team pace limits --cap 14 --stop 9"
