#!/usr/bin/env bash
# Applies every packages/db/migrations/*.sql file not yet recorded in
# schema_migrations, in name order, each in its own transaction.
# Plain psql, so it works the same on Netlify Database (Neon) and Supabase.
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL must be set}"
dir="$(cd "$(dirname "$0")/../migrations" && pwd)"

psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -c \
  "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())"

for file in "$dir"/*.sql; do
  name="$(basename "$file")"
  applied="$(psql "$DATABASE_URL" -tA -c "select 1 from schema_migrations where name = '$name'")"
  if [[ "$applied" == "1" ]]; then
    continue
  fi
  echo "applying $name"
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -f "$file"
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -c "insert into schema_migrations (name) values ('$name')"
done
