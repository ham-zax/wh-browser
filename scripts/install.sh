#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
bin="$HOME/.local/bin"
for package in browser browser-fast; do
  if [[ ! -d "$root/providers/$package/node_modules" ]]; then
    echo "Install dependencies first: npm --prefix $root/providers/$package ci --ignore-scripts" >&2
    exit 1
  fi
done

mkdir -p "$bin"
for name in wh-browser agent-browser; do
  if [[ -e "$bin/$name" && ! -L "$bin/$name" ]]; then
    echo "Refusing to replace $bin/$name" >&2
    exit 1
  fi
done

node "$root/scripts/setup-browser-fast-config.mjs"
ln -sfnT "$root/bin/wh-browser" "$bin/wh-browser"
ln -sfnT "$root/providers/browser-fast/agent-browser-cli.mjs" "$bin/agent-browser"
