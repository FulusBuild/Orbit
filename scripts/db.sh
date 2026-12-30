#!/bin/sh
# Needs a superuser connection to a fresh, disposable database.
set -e
cd "$(dirname "$0")/.."
: "${DATABASE_URL:?set DATABASE_URL}"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/001_init.sql
psql "$DATABASE_URL" -f db/tests/rls.sql
