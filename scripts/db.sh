#!/bin/sh
# Needs a superuser connection to a fresh, disposable database.
set -eu
cd "$(dirname "$0")/.."
: "${DATABASE_URL:?set DATABASE_URL}"

for migration in db/migrations/*.sql; do
  [ -f "$migration" ] || continue
  printf 'Applying %s\n' "$migration"
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$migration"
done

printf 'Running row-level security tests\n'
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/tests/rls.sql
