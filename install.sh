#!/usr/bin/env bash
# One command: install openclaw-team on this host (works without the other repos).
#   ./install.sh          show every change, ask, then apply and verify
#   ./install.sh --yes    the same without the question
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
YES=${1:-}
say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
command -v python3 >/dev/null || { echo "Python 3 is needed: install it (e.g. sudo apt install python3) and run this again."; exit 1; }
if ! command -v openclaw >/dev/null && [ ! -x "$HOME/.openclaw/bin/openclaw" ]; then
  echo "OpenClaw is not installed. Install it first:"
  echo "  curl -fsSL https://openclaw.ai/install.sh | bash"
  echo "(or use the openclaw-village installer, which installs OpenClaw and all three repos for you)"
  exit 1
fi
CONF="${XDG_CONFIG_HOME:-$HOME/.config}/openclaw-team"
mkdir -p "$CONF"
if [ ! -f "$CONF/private.toml" ] && [ ! -f "$HERE/private.toml" ]; then
  cp "$HERE/private.example.toml" "$CONF/private.toml"
  chmod 600 "$CONF/private.toml"
  say "Created $CONF/private.toml"
  echo "Fill in your own values (bot names, ids, paths), then run ./install.sh again."
  exit 0
fi
say "1/3  What will change (nothing is written yet)"
"$HERE/bin/team" apply --dry-run
if [ "$YES" != "--yes" ]; then
  read -r -p "Apply these changes? [y/N] " a
  [[ $a == [yY]* ]] || { echo "Nothing changed."; exit 0; }
fi
say "2/3  Installing (a backup is taken first)"
"$HERE/bin/team" apply
say "3/3  Checking"
"$HERE/bin/team" verify
say "Done. Daily budget: bin/team pace status · change limits: bin/team pace limits --cap 14 --stop 9"
