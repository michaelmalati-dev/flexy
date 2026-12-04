#!/usr/bin/env bash
# Tests migrate.sh itself (#23 L4): a migration and its schema_migrations row
# commit together or not at all, and a file name is data, never SQL.
# Run by test.sh. Uses its own scratch database and a temporary directory of
# made-up migrations.
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL must be set}"
here="$(cd "$(dirname "$0")" && pwd)"

db="flexy_migrate_test_$$"
admin_url="$DATABASE_URL"
work="$(mktemp -d)"
psql "$admin_url" -v ON_ERROR_STOP=1 -q -c "create database $db"
trap 'psql "$admin_url" -q -c "drop database if exists $db" >/dev/null; rm -rf "$work"' EXIT
export DATABASE_URL="${admin_url%/*}/$db"
export MIGRATIONS_DIR="$work"

q() { psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -tA -c "$1"; }
fail() { echo "FAILED migrate.sh: $1" >&2; exit 1; }

# 1. A good migration, written like the real ones, with a quote in its name.
cat > "$work/0001_it's fine.sql" <<'SQL'
begin;
create table one (id int);
commit;
SQL
bash "$here/migrate.sh" >/dev/null
[[ "$(q "select count(*) from schema_migrations where name = '0001_it''s fine.sql'")" == "1" ]] || fail "a file name with a quote was not recorded as written"
[[ "$(q "select to_regclass('public.one') is not null")" == "t" ]] || fail "the first migration was not applied"

# 2. A migration that fails half-way leaves nothing behind and is not recorded.
cat > "$work/0002_fails.sql" <<'SQL'
begin;
create table two (id int);
select 1 / 0;
commit;
SQL
if bash "$here/migrate.sh" >/dev/null 2>&1; then fail "a failing migration reported success"; fi
[[ "$(q "select to_regclass('public.two') is null")" == "t" ]] || fail "a failed migration left its table behind"
[[ "$(q "select count(*) from schema_migrations")" == "1" ]] || fail "a failed migration was recorded"
rm "$work/0002_fails.sql"

# 3. The file applies but recording it fails (here: the name is already
#    taken). Applied and recorded are one transaction, so the table is gone
#    too. Before, the file committed on its own and the next run re-applied it.
cat > "$work/0003_record_fails.sql" <<'SQL'
begin;
create table three (id int);
insert into schema_migrations (name) values ('0003_record_fails.sql');
commit;
SQL
if bash "$here/migrate.sh" >/dev/null 2>&1; then fail "a migration whose record failed reported success"; fi
[[ "$(q "select to_regclass('public.three') is null")" == "t" ]] || fail "a migration was applied without being recorded"
rm "$work/0003_record_fails.sql"

# 4. A file that manages several transactions can't be made atomic: refused.
cat > "$work/0004_two_transactions.sql" <<'SQL'
begin;
create table four (id int);
commit;
begin;
create table five (id int);
commit;
SQL
if bash "$here/migrate.sh" >/dev/null 2>&1; then fail "a file with two transactions was applied"; fi
[[ "$(q "select to_regclass('public.four') is null")" == "t" ]] || fail "part of a two-transaction file was applied"
rm "$work/0004_two_transactions.sql"

# 5. Running again applies nothing new.
bash "$here/migrate.sh" >/dev/null
[[ "$(q "select count(*) from schema_migrations")" == "1" ]] || fail "a second run changed schema_migrations"

echo "migrate.sh: all 5 checks passed"
