#!/usr/bin/env bash
# The quality gate. Must pass before every commit and in CI.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
step() { printf '\n\033[1;35m== %s\033[0m\n' "$*"; }
step "scripts"
for f in scripts/*.sh scripts/hooks/*; do bash -n "$f"; done
node --check scripts/cf-assets.mjs && node --check worker/index.js
step "benchmark (quick) + MBB schema"
npm run bench -- --quick --out "$TMP/mbb.json"
node scripts/validate_mbb.mjs "$TMP/mbb.json" --protocol semantic-interceptor
node scripts/validate_mbb.mjs results/mbb.json --protocol semantic-interceptor
cmp -s results/mbb.json site/public/data/mbb.json || { echo 'site/public/data/mbb.json must equal results/mbb.json' >&2; exit 1; }
step "site"
npm run check
step "deploy dry run"
bash scripts/deploy.sh --dry-run
printf '\n\033[1;32m✔ all checks passed\033[0m\n'
