#!/usr/bin/env bash
# ══════════════════════════════════════════════════════════════════════
# ── setup.sh — ONE command for macOS / Linux, every day the same ──────
# ══════════════════════════════════════════════════════════════════════
#
#   bash scripts/setup.sh           check → list what is missing → install on ONE yes for the list → start the tool
#                                   (into this project, except the test browser: Playwright's cache in the user's folder)
#   bash scripts/setup.sh --check   look only (installs nothing)
#   bash scripts/setup.sh --yes     install what is missing without asking
#
# This file has ONE job: make sure a Node.js new enough to run `scripts/setup.mjs` exists, because a Node
# script cannot install the Node it runs on. Everything after that — dependencies, the Salesforce CLI, the
# browser for UI tests, which org, starting — is `setup.mjs`, shared with Windows.
#
# Node, in this order: a new enough one on PATH (used as it is) → this project's own runtime
# (`.node-runtime/`, from an earlier run) → the official Node.js 24 LTS archive unpacked into
# `.node-runtime/`. Never Homebrew and never a system install: what this script installs stays inside the
# project, so "no administrator password" holds on every machine and nothing another project relies on
# changes. The archive's SHA256 is checked against nodejs.org's own list — that guards against a
# truncated or corrupted download; authenticity rests on HTTPS to nodejs.org.
#
# The floor is package.json `engines.node`. Verified on macOS; Linux is claimed and unverified.
set -euo pipefail

cd "$(dirname "$0")/.." || exit 1 # project root

bold()   { printf "\033[1m%s\033[0m\n"  "$1"; }
green()  { printf "\033[32m%s\033[0m\n" "$1"; }
yellow() { printf "\033[33m%s\033[0m\n" "$1"; }
red()    { printf "\033[31m%s\033[0m\n" "$1"; }

NEED_NODE=$(grep -A3 '"engines"' package.json | grep '"node"' | sed -E 's/[^0-9]*([0-9]+).*/\1/' || true)
NEED_NODE=${NEED_NODE:-24}
RUNTIME="$PWD/.node-runtime"

node_ok() { command -v node >/dev/null 2>&1 && [ "$(node -v | sed 's/v//' | cut -d. -f1)" -ge "$NEED_NODE" ]; }

CHECK=0; YES=0; ASK=0
for a in "$@"; do case "$a" in --check) CHECK=1 ;; --yes) YES=1 ;; --ask) ASK=1 ;; esac; done

echo
bold "RLM QA Tool — setup"

if ! node_ok && [ -x "$RUNTIME/bin/node" ]; then
  export PATH="$RUNTIME/bin:$PATH" # this project's own Node, from an earlier run
fi

if ! node_ok; then
  if command -v node >/dev/null 2>&1; then yellow "Node.js $(node -v) is too old (need ${NEED_NODE}+)."; else yellow "Node.js is not installed."; fi
  if [ "$CHECK" = 1 ]; then red "  ✗ Node.js ${NEED_NODE}+ — missing. Run: bash scripts/setup.sh — it installs it (no administrator password)"; exit 1; fi
  if [ "$YES" != 1 ]; then
    # No terminal is not consent — the same rule setup.mjs follows. --ask reads the answer from stdin.
    [ -t 0 ] || [ "$ASK" = 1 ] || { red "  no terminal to answer in, so nothing was installed — run it in a terminal, or add --yes"; exit 1; }
    read -r -p "  Install Node.js ${NEED_NODE} into this project (.node-runtime — nothing global, no administrator password)? [Y/n] " answer || answer=n
    case "$answer" in [nN]*) yellow "Nothing installed. When ready: bash scripts/setup.sh"; exit 0 ;; esac
  fi
  {
    case "$(uname)" in Darwin) os=darwin ;; Linux) os=linux ;; *) red "unsupported system $(uname) — install Node.js ${NEED_NODE}+ from https://nodejs.org"; exit 1 ;; esac
    case "$(uname -m)" in arm64|aarch64) arch=arm64 ;; x86_64|amd64) arch=x64 ;; *) red "unsupported CPU $(uname -m) — install Node.js from https://nodejs.org"; exit 1 ;; esac
    base="https://nodejs.org/dist/latest-v24.x"
    echo "  downloading Node.js 24 LTS (${os}-${arch}) into .node-runtime — no administrator password needed…"
    sums=$(curl -fsSL "$base/SHASUMS256.txt") || { red "cannot reach nodejs.org — check the network / VPN, then run the same command again"; exit 1; }
    line=$(printf "%s\n" "$sums" | grep -E "node-v[0-9.]+-${os}-${arch}\.tar\.gz$" | head -1)
    file=$(printf "%s" "$line" | awk '{print $2}')
    want=$(printf "%s" "$line" | awk '{print $1}')
    [ -n "$file" ] || { red "no Node.js 24 build for ${os}-${arch} on nodejs.org — install it from https://nodejs.org"; exit 1; }
    tmp=$(mktemp -d)
    curl -fsSL "$base/$file" -o "$tmp/$file" || { red "download failed — run the same command again"; rm -rf "$tmp"; exit 1; }
    if command -v shasum >/dev/null 2>&1; then got=$(shasum -a 256 "$tmp/$file" | awk '{print $1}'); else got=$(sha256sum "$tmp/$file" | awk '{print $1}'); fi
    [ "$got" = "$want" ] || { red "the Node.js download does not match nodejs.org's SHA256 — nothing installed; run the same command again"; rm -rf "$tmp"; exit 1; }
    rm -rf "$RUNTIME" && mkdir -p "$RUNTIME"
    tar -xzf "$tmp/$file" -C "$RUNTIME" --strip-components=1
    rm -rf "$tmp"
    export PATH="$RUNTIME/bin:$PATH"
  }
  node_ok || { red "Node.js is still not usable — open a new terminal and run the same command again"; exit 1; }
fi
green "  ✓ Node.js $(node -v)"

exec node scripts/setup.mjs "$@"
