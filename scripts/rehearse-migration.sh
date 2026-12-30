#!/usr/bin/env bash
# Rehearse the migration of this branch on a copy of production, and say
# whether it can be delivered: `scripts/rehearse-migration.sh <backup file>`.
# `--help` says what it needs, what it writes and what its exit code means.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
if [ ! -e "$here/../packages/platform/node_modules/postgres" ]; then
  echo 'Les dépendances ne sont pas installées ici : lance `nr setup`, puis recommence.' >&2
  exit 2
fi
exec node "$here/rehearse-migration/main.mjs" "$@"
