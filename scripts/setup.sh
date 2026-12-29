#!/usr/bin/env bash
# Make this checkout ready to run, whatever created it: `nr setup`. It can be
# run again at any time, and rewrites the demo account each time.
#
# A worktree gets its own database, URLs and MCP server; the primary checkout
# keeps the shared database `abacus` and the addresses of its .env.local.
set -euo pipefail

cd "$(dirname "$0")/.."

primary=$(git worktree list --porcelain | sed -n '1s/^worktree //p')
git_dir=$(git rev-parse --absolute-git-dir)
env_file=apps/web/.env.local
psql_dev() {
  docker compose -f "$primary/compose.dev.yml" exec -T db psql -U abacus -d postgres -v ON_ERROR_STOP=1 "$@" </dev/null
}

git submodule update --init --recursive
ni --frozen-lockfile
# The compose file is the primary checkout's: the server is shared, and `up`
# from another checkout would recreate it. Nothing else starts it after a reboot.
docker compose -f "$primary/compose.dev.yml" up -d --wait

# Drop the databases of the worktrees that are gone. Each carries the git
# directory of its worktree as a comment (written below, in
# scripts/dev-db/reset.sh and in packages/test-harness/src/database.ts); git
# keeps the worktree's current path there, so a moved one is still found. A
# database without that comment is never touched.
mapfile -t owned < <(psql_dev -At -F '|' -c "
  SELECT datname, substr(shobj_description(oid, 'pg_database'), 10) FROM pg_database
  WHERE shobj_description(oid, 'pg_database') LIKE 'worktree /%'")
for line in "${owned[@]}"; do
  if ! (cd "${line#*|}" && [ -e "$(<gitdir)" ]) 2>/dev/null; then
    psql_dev -q -c "DROP DATABASE IF EXISTS \"${line%%|*}\" WITH (FORCE)"
    echo "Dropped ${line%%|*}: its worktree is gone."
  fi
done

# The file holds the auth secret: copied or generated, never printed.
if [ ! -f "$env_file" ]; then
  if [ -f "$primary/$env_file" ]; then
    cp "$primary/$env_file" "$env_file"
  else
    (umask 077 && cat >"$env_file") <<ENV
DATABASE_URL=postgresql://abacus:abacus@127.0.0.1:5544/abacus
BETTER_AUTH_SECRET=$(openssl rand -base64 32)
PUBLIC_URL=http://localhost:3000
MCP_URL=http://localhost:3001/mcp
ENV
  fi
fi

if [ "$git_dir" != "$(git rev-parse --path-format=absolute --git-common-dir)" ]; then
  # The name is kept from the first setup: a branch renamed later keeps its
  # database and its URLs.
  name_file=$git_dir/abacus-dev-name
  branch=$(cat "$name_file" 2>/dev/null || git branch --show-current)
  branch=${branch:-$(basename "$PWD")}
  name=$(tr -c 'a-zA-Z0-9\n' '-' <<<"$branch")
  database=abacus_$(tr '[:upper:]' '[:lower:]' <<<"$branch" | tr -c 'a-z0-9\n' '_')
  database=${database:0:63} # what Postgres keeps of a name

  if [ -z "$(psql_dev -At -c "SELECT 1 FROM pg_database WHERE datname = '$database'")" ]; then
    # Copied, to bring along what was entered by hand in the shared database. By
    # a dump: TEMPLATE refuses a source an app has open.
    docker compose -f "$primary/compose.dev.yml" exec -T db bash -c '
      set -o pipefail
      createdb -U abacus "$1" &&
        pg_dump -U abacus abacus | psql -U abacus -d "$1" -v ON_ERROR_STOP=1 -q -1 >/dev/null ||
        { dropdb -U abacus --if-exists "$1"; exit 1; }' copy "$database" </dev/null
    psql_dev -q -c "COMMENT ON DATABASE $database IS 'worktree ${git_dir//\'/\'\'}'"
  fi

  # --no-worktree: the name already carries the branch.
  public_url=$(portless get --no-worktree "$name.abacus")
  mcp_url=$(portless get --no-worktree "$name-mcp.abacus")/mcp
  # Better Auth validates PUBLIC_URL and tokens are bound to MCP_URL: the copied
  # values would break sign-in here.
  sed -i \
    -e "s#^DATABASE_URL=.*#DATABASE_URL=postgresql://abacus:abacus@127.0.0.1:5544/$database#" \
    -e "s#^PUBLIC_URL=.*#PUBLIC_URL=$public_url#" \
    -e "\$a MCP_URL=$mcp_url" \
    -e '/^MCP_URL=/d' \
    "$env_file"
fi

# A Claude Code session opened here talks to this checkout's MCP server
# (.mcp.json reads MCP_URL). Merged, so what the file already holds stays.
node --env-file="$env_file" -e '
const fs = require("node:fs")
const path = ".claude/settings.local.json"
const settings = fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, "utf8")) : {}
settings.env = { ...settings.env, MCP_URL: process.env.MCP_URL }
fs.writeFileSync(path, JSON.stringify(settings, null, 2) + "\n")
'

node --env-file="$env_file" packages/platform/src/migrate.ts
node packages/test-harness/src/database.ts env
node --env-file="$env_file" packages/data-seed/src/main.ts

# Written last: scripts/dev.sh reads it as "this worktree is ready".
[ -z "${name_file:-}" ] || echo "$branch" >"$name_file"
