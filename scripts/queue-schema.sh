#!/bin/sh
# Install or upgrade the pg-boss-owned schema using the controlled migrator.
set -eu
cd "$(dirname "$0")/.."

if [ -z "${QUEUE_MIGRATION_URL:-}" ] && [ -f .env ]; then
  QUEUE_MIGRATION_URL=$(sed -n 's/^QUEUE_MIGRATION_URL=//p' .env | tail -n 1)
  export QUEUE_MIGRATION_URL
fi
if [ -z "${DATABASE_URL:-}" ] && [ -f .env ]; then
  DATABASE_URL=$(sed -n 's/^DATABASE_URL=//p' .env | tail -n 1)
  export DATABASE_URL
fi

: "${QUEUE_MIGRATION_URL:?Set QUEUE_MIGRATION_URL in the shell or root .env file}"
: "${DATABASE_URL:?Set DATABASE_URL to the database administrator connection}"

npx --no-install pg-boss migrate --connection-string "$QUEUE_MIGRATION_URL"

# Revoke database-level schema creation after pg-boss has created/updated its
# dedicated schema. Runtime instances never receive database CREATE privileges.
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
  -c "REVOKE CREATE ON DATABASE current_database() FROM orbit_migrator" 2>/dev/null || \
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
  -c "DO \$\$ BEGIN EXECUTE format('REVOKE CREATE ON DATABASE %I FROM orbit_migrator', current_database()); END \$\$;"

psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/queue-runtime-grants.sql
