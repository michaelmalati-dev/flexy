#!/usr/bin/env bash
# Applies every packages/db/migrations/*.sql file not yet recorded in
# schema_migrations, in name order.
#
# Each file and its schema_migrations row commit in ONE transaction
# (psql --single-transaction), so a migration is either applied and recorded
# or neither (#23 L4). The files carry their own "begin;" and "commit;" lines
# so they can also be run by hand; those two lines are left out here, or the
# file's commit would end the transaction before the row is written.
#
# The file name reaches SQL only as a psql variable (:'name'), which psql
# quotes itself. It is never pasted into a statement.
#
# Plain psql, so it works the same on Netlify Database (Neon) and Supabase.
# MIGRATIONS_DIR overrides the directory (used by test-migrate.sh).
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL must be set}"
here="$(cd "$(dirname "$0")" && pwd)"
dir="${MIGRATIONS_DIR:-$here/../migrations}"
dir="$(cd "$dir" && pwd)"

psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -c \
  "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())"

for file in "$dir"/*.sql; do
  [[ -e "$file" ]] || continue
  name="$(basename "$file")"
  applied="$(psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -tA -v name="$name" -f "$here/sql/migration-applied.sql")"
  if [[ "$applied" == "1" ]]; then
    continue
  fi
  # One transaction per file only works if the file doesn't manage several itself.
  begins="$(grep -c -i -E '^begin;[[:space:]]*$' "$file" || true)"
  commits="$(grep -c -i -E '^commit;[[:space:]]*$' "$file" || true)"
  if (( begins > 1 || commits > 1 || begins != commits )); then
    echo "migrate: $name must have one 'begin;' and one 'commit;' line, or neither" >&2
    exit 1
  fi
  echo "applying $name"
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q --single-transaction -v name="$name" \
    -f <(sed -E -e '/^[Bb][Ee][Gg][Ii][Nn];[[:space:]]*$/d' -e '/^[Cc][Oo][Mm][Mm][Ii][Tt];[[:space:]]*$/d' "$file") \
    -f "$here/sql/record-migration.sql"
done
