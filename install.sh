#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

command -v node >/dev/null 2>&1 || { echo "Node.js 20+ is required" >&2; exit 1; }
command -v npm >/dev/null 2>&1 || { echo "npm is required" >&2; exit 1; }
case ${1-} in
  --cli-only) ;;
  '') command -v codex >/dev/null 2>&1 || { echo "Codex CLI is required (or use --cli-only)" >&2; exit 1; } ;;
  *) echo "Usage: ./install.sh [--cli-only]" >&2; exit 1 ;;
esac
[ "$#" -le 1 ] || exit 1

NODE_MAJOR=$(node -p 'Number(process.versions.node.split(".")[0])')
[ "$NODE_MAJOR" -ge 20 ] || { echo "Node.js 20+ is required" >&2; exit 1; }

# A directory install links the checkout; an NVM global prefix moves on upgrade.
PREFIX=${ATLAS_PREFIX:-"$HOME/.local"}
CLI="$PREFIX/bin/atlas"
case "$PREFIX" in /*) ;; *) echo "ATLAS_PREFIX must be absolute" >&2; exit 1 ;; esac
if [ -e "$CLI" ] || [ -L "$CLI" ]; then
  node -e 'const fs=require("node:fs"); const [bin, target]=process.argv.slice(1);
    if (!fs.lstatSync(bin).isSymbolicLink() || fs.realpathSync(bin)!==fs.realpathSync(target)) process.exit(1)' \
    "$CLI" "$PREFIX/lib/node_modules/@aiua/atlas/plugins/atlas/bin/atlas.mjs" || {
      echo "Existing $CLI is not the managed npm link; leaving it unchanged" >&2; exit 1;
    }
fi
PACK=$(mktemp -d "${TMPDIR:-/tmp}/atlas-pack.XXXXXXXX")
trap 'rm -f "$PACK"/*.tgz; rmdir "$PACK"' EXIT
npm pack "$ROOT" --offline --ignore-scripts --silent --pack-destination "$PACK"
npm install --global --prefix "$PREFIX" --offline --ignore-scripts --no-audit --no-fund "$PACK"/*.tgz
"$CLI" --version
if [ "$(command -v atlas || :)" != "$CLI" ]; then
  echo "Put $PREFIX/bin first in the host PATH (before NVM's bin)." >&2
fi
if [ "${1-}" = --cli-only ]; then exit 0; fi

"$CLI" install

cat <<'EOF'
Knowledge routing only: atlas init .
With Trellis tracking:  atlas bootstrap . --platform codex
Claude Code: use --platform claude for bootstrap, or atlas install --claude . after Atlas init.
Then edit .atlas/config.json and re-run atlas index . after knowledge changes.
Codex: run atlas doctor . --codex-hooks with the host's CODEX_HOME and review trust in Codex.
Reload the actual host's app-server. Kettu and standalone Codex Desktop use separate processes.
Claude Code picks up the hook when you open a new session.
EOF
