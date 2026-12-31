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

revoke_database_create() {
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "REVOKE CREATE ON DATABASE orbit FROM orbit_migrator"
}

cleanup() {
  status=$?
  trap - EXIT
  if ! revoke_database_create; then
    echo "Failed to revoke temporary database CREATE privilege from orbit_migrator." >&2
    status=1
  fi
  exit "$status"
}

# pg-boss needs database-level CREATE while it creates its dedicated schema.
# Always revoke this temporary privilege, including when migration fails.
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "GRANT CREATE ON DATABASE orbit TO orbit_migrator"
trap cleanup EXIT

npx --no-install pg-boss migrate --connection-string "$QUEUE_MIGRATION_URL"

# Revoke before applying the narrower runtime grants. The EXIT cleanup retries
# the revoke if this first attempt fails.
revoke_database_create
trap - EXIT

psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/queue-runtime-grants.sql
