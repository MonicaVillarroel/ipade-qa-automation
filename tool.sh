#!/usr/bin/env bash
# Run a command of this project with the project's own Node and Salesforce CLI on the PATH.
#
#   bash tool.sh doctor                       = npm run doctor
#   bash tool.sh test:run -- example-story    = npm run test:run -- example-story
#   bash tool.sh npm ci        bash tool.sh node -v        bash tool.sh sf org list
#
# Needed only on a machine where set-up installed Node into .node-runtime/ (no Node 24 of its own): there a
# plain `npm` is not found. Where Node is installed normally, `npm run <command>` is the same thing.
set -euo pipefail
cd "$(dirname "$0")" || exit 1
NEED=$(grep -A3 '"engines"' package.json | grep '"node"' | sed -E 's/[^0-9]*([0-9]+).*/\1/' || true)
NEED=${NEED:-24}
node_ok() { command -v node >/dev/null 2>&1 && [ "$(node -v | sed 's/v//' | cut -d. -f1)" -ge "$NEED" ]; }
# The person's own Node wins when it is new enough; otherwise the project's own goes in front.
if ! node_ok && [ -x "$PWD/.node-runtime/bin/node" ]; then export PATH="$PWD/.node-runtime/bin:$PATH"; fi
[ -d "$PWD/.sf-cli/node_modules/.bin" ] && export PATH="$PATH:$PWD/.sf-cli/node_modules/.bin"
node_ok || { echo "Node.js ${NEED}+ is not here yet. Run: bash setup.sh --install-only"; exit 1; }
[ $# -gt 0 ] || { echo "usage: bash tool.sh <npm script> [-- args]   |   bash tool.sh npm|node|npx|sf|git <args>"; exit 2; }
case "$1" in
  npm|node|npx|sf|git) exec "$@" ;;
  *) exec npm run "$@" ;;
esac
