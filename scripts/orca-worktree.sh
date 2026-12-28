#!/usr/bin/env bash
# One worktree's dev environment under Orca: its own database, URLs, dev
# servers, and their cleanup. orca.yaml calls it; the steps mirror
# .config/wt.toml, which worktrunk runs for the same purpose.
set -euo pipefail

root=${ORCA_ROOT_PATH:-$(git worktree list --porcelain | sed -n '1s/^worktree //p')}
# The branch name at setup, kept because a branch renamed later must still find
# its database and URLs.
branch_file=$(git rev-parse --git-dir)/orca-setup-branch
branch=$(cat "$branch_file" 2>/dev/null || git branch --show-current)
name=$(tr -c 'a-zA-Z0-9\n' '-' <<<"$branch")                            # worktrunk's sanitize
db=abacus_$(tr '[:upper:]' '[:lower:]' <<<"$branch" | tr -c 'a-z0-9\n' '_') # sanitize_db
psql_dev() { docker compose -f "$root/compose.dev.yml" exec -T db psql -U abacus -d postgres -c "$1"; }

case ${1:-} in
setup)
  echo "$branch" >"$branch_file"
  git submodule update --init --recursive
  ni --frozen-lockfile
  # Nothing restarts the shared dev database with the machine.
  docker compose -f "$root/compose.dev.yml" up -d --wait
  # A setup that failed further down can be run again.
  psql_dev "SELECT 'exists' FROM pg_database WHERE datname = '$db'" | grep exists >/dev/null ||
    psql_dev "CREATE DATABASE $db TEMPLATE abacus"
  dev_url=$(portless get --no-worktree "$name.abacus")
  mcp_url="$(portless get --no-worktree "$name-mcp.abacus")/mcp"
  # A Claude Code session opened here talks to this worktree's MCP server.
  node -e '
const fs = require("node:fs")
const path = ".claude/settings.local.json"
const settings = fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, "utf8")) : {}
settings.env = { ...settings.env, MCP_URL: process.argv[1] }
fs.mkdirSync(".claude", { recursive: true })
fs.writeFileSync(path, JSON.stringify(settings, null, 2) + "\n")
' "$mcp_url"
  # Better Auth validates PUBLIC_URL, so the copied value would break sign-in.
  sed -i \
    -e "s#^DATABASE_URL=.*#DATABASE_URL=postgresql://abacus:abacus@127.0.0.1:5544/$db#" \
    -e "s#^PUBLIC_URL=.*#PUBLIC_URL=$dev_url#" \
    -e "\$a MCP_URL=$mcp_url" \
    -e '/^MCP_URL=/d' \
    apps/web/.env.local
  node --env-file=apps/web/.env.local packages/core/src/db/migrate.ts
  node packages/test-harness/src/database.ts env
  node --env-file=apps/web/.env.local packages/data-seed/src/main.ts
  ;;
web)
  exec portless "$name.abacus" pnpm --filter @abacus/web dev
  ;;
mcp)
  mcp_url=$(sed -n 's/^MCP_URL=//p' apps/web/.env.local)
  MCP_ALLOWED_HOSTS=$(node -e 'console.log(new URL(process.argv[1]).hostname)' "$mcp_url") \
    NODE_OPTIONS=--use-system-ca exec portless "$name-mcp.abacus" \
    node --env-file=apps/web/.env.local apps/mcp/src/main.ts
  ;;
archive)
  # The servers may still run; stop them before dropping their database.
  pkill -TERM -f "[/]portless $name.abacus " || true
  pkill -TERM -f "[/]portless $name-mcp.abacus " || true
  node packages/test-harness/src/database.ts drop || true
  psql_dev "DROP DATABASE IF EXISTS $db WITH (FORCE)"
  ;;
*) echo "usage: $0 setup|web|mcp|archive" >&2; exit 2 ;;
esac
