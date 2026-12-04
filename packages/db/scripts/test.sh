#!/usr/bin/env bash
# Runs the migrations on a fresh database, then every SQL test in
# packages/db/test. A test fails by raising an exception.
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL must be set}"
here="$(cd "$(dirname "$0")" && pwd)"

test_db="flexy_test_$$"
admin_url="$DATABASE_URL"
psql "$admin_url" -v ON_ERROR_STOP=1 -q -c "create database $test_db"
trap 'psql "$admin_url" -q -c "drop database if exists $test_db" >/dev/null' EXIT

# Swap the database name at the end of the URL.
export DATABASE_URL="${admin_url%/*}/$test_db"

bash "$here/migrate.sh"
# Running twice must be a no-op.
bash "$here/migrate.sh"

for file in "$here"/../test/*.sql; do
  echo "test $(basename "$file")"
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -f "$file"
done
# The migration runner's own guarantees, on a database of its own.
DATABASE_URL="$admin_url" bash "$here/test-migrate.sh"
echo "database tests passed"
