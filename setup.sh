#!/usr/bin/env bash
# The one set-up command, from the repository's root. Needs only a shell and git.
#
#   bash setup.sh --check          look only: installs nothing; exit 0 = this machine is ready, 1 = it is not
#   bash setup.sh                  list what is missing, ask ONCE for the list (Enter = yes), then start the tool
#   bash setup.sh --yes            install what is missing without asking
#   bash setup.sh --install-only   install (asking, or with --yes) and start nothing
#
# Where things go: Node, the packages and the Salesforce CLI into this folder; the test browser into
# Playwright's cache in your user folder. Nothing global, no administrator password.
#
# Node.js itself, when missing or too old, is installed by scripts/setup.sh into .node-runtime/ in this folder:
# the official archive from nodejs.org, checked against nodejs.org's own SHA256 list. No administrator
# password, nothing global. Everything after that is scripts/setup.mjs, shared with Windows.
set -euo pipefail
cd "$(dirname "$0")" || exit 1
command -v git >/dev/null 2>&1 || { echo "git is required. macOS: xcode-select --install   Linux: your package manager. Then run: bash setup.sh"; exit 1; }
exec bash scripts/setup.sh "$@"
