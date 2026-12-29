#!/usr/bin/env bash
# The web app and the MCP server of this checkout, in one terminal: `nr dev`.
# Sets the checkout up first when that was never done.
set -euo pipefail

cd "$(dirname "$0")/.."

env_file=apps/web/.env.local
git_dir=$(git rev-parse --absolute-git-dir)
primary=$(git worktree list --porcelain | sed -n '1s/^worktree //p')

if [ "$git_dir" = "$(git rev-parse --path-format=absolute --git-common-dir)" ]; then
  ready=$env_file
else
  ready=$git_dir/abacus-dev-name
fi
if [ -f "$ready" ]; then
  # Nothing else starts the shared database after a reboot.
  docker compose -f "$primary/compose.dev.yml" up -d --wait
else
  scripts/setup.sh
fi

# Serve a command on the address .env.local gives it: through portless for a
# *.localhost name, on the port of the URL otherwise.
serve() {
  local url=$1 host port
  shift
  read -r host port < <(node -e '
const { hostname, port } = new URL(process.argv[1])
console.log(hostname, port)' "$url")
  if [[ $host == *.localhost ]]; then
    exec portless "${host%.localhost}" "$@"
  fi
  PORT=$port exec "$@"
}

public_url=$(sed -n 's/^PUBLIC_URL=//p' "$env_file")
mcp_url=$(sed -n 's/^MCP_URL=//p' "$env_file")
mcp_host=$(node -e 'console.log(new URL(process.argv[1]).hostname)' "$mcp_url")

pids=()
trap 'kill "${pids[@]}" 2>/dev/null || true' EXIT
serve "$public_url" pnpm --filter @abacus/web dev &
pids+=($!)
# It reads the web's keys behind the local HTTPS, hence the system CA.
MCP_ALLOWED_HOSTS=$mcp_host NODE_OPTIONS=--use-system-ca \
  serve "$mcp_url" node --env-file="$env_file" apps/mcp/src/main.ts &
pids+=($!)
echo "web: $public_url   mcp: $mcp_url"

# One stopping stops the other, and so does removing the worktree: Next writes
# its cache back as it is deleted, and would outlive the directory. Git's own
# record of the worktree goes even when that leaves files behind.
while [ -d "$git_dir" ] && kill -0 "${pids[0]}" 2>/dev/null && kill -0 "${pids[1]}" 2>/dev/null; do
  sleep 1
done
