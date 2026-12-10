#!/usr/bin/env bash
# Runs the phone layout tests (apps/desk/e2e) end to end:
#   1. builds a fresh database, desk_e2e, on the server DATABASE_URL points at
#      (DATABASE_URL must be a login that can create databases, such as the
#      local or CI postgres login), runs the migrations and the seed script;
#   2. starts the API (as flexy_api, created here if it's missing) and the web app;
#   3. runs Playwright, then stops both.
# Usage: DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres bash apps/desk/e2e/run.sh [playwright args]
set -euo pipefail
cd "$(dirname "$0")/../../.."   # the repository root

: "${DATABASE_URL:?set DATABASE_URL to a login that can create databases}"
SERVER="${DATABASE_URL%/*}"
E2E_DB="$SERVER/desk_e2e"
API_PASSWORD="${E2E_API_PASSWORD:-e2e-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')}"
HOSTPART="${SERVER#*@}"

psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -c "drop database if exists desk_e2e" -c "create database desk_e2e"
DATABASE_URL="$E2E_DB" pnpm -s db:migrate >/dev/null
psql "$E2E_DB" -v ON_ERROR_STOP=1 -q <<SQL
do \$\$ begin
  if not exists (select 1 from pg_roles where rolname = 'flexy_api') then
    create role flexy_api login noinherit;
  end if;
end \$\$;
alter role flexy_api login password '$API_PASSWORD';
grant flexy_app to flexy_api with inherit true;
SQL
ORG=$(DATABASE_URL="$E2E_DB" pnpm --filter @flexy/desk-app exec tsx server/seed.ts | sed -n 's/^DESK_ORG_ID=//p')
[[ -n "$ORG" ]] || { echo "The seed script printed no DESK_ORG_ID" >&2; exit 1; }

LOGS="${E2E_LOGS:-/tmp/desk-e2e}"; mkdir -p "$LOGS"
# Something already answering on these ports would be tested instead of this build.
for port in 8787 5173; do
  if curl -s -o /dev/null "http://localhost:$port"; then echo "Port $port is already in use; stop that server first." >&2; exit 1; fi
done
# Each server runs in its own process group, so stopping it stops pnpm's children too.
DATABASE_URL="postgres://flexy_api:$API_PASSWORD@$HOSTPART/desk_e2e" DESK_ORG_ID="$ORG" \
  setsid pnpm --filter @flexy/desk-app api >"$LOGS/api.log" 2>&1 &
API_PID=$!
setsid pnpm --filter @flexy/desk-app exec vite --port 5173 --strictPort >"$LOGS/web.log" 2>&1 &
WEB_PID=$!
stop() { kill -- "-$API_PID" "-$WEB_PID" 2>/dev/null || true; }
trap stop EXIT

for _ in $(seq 1 60); do
  code=$(curl -s -o /dev/null -w '%{http_code}' http://localhost:5173/api/me || true)
  [[ "$code" == "401" ]] && break
  sleep 1
done
[[ "${code:-}" == "401" ]] || { echo "The API or web app didn't start; see $LOGS" >&2; tail -20 "$LOGS/api.log" "$LOGS/web.log" >&2; exit 1; }

E2E_RUN="$(date +%s)" pnpm --filter @flexy/desk-app exec playwright test -c e2e/playwright.config.ts "$@"
