#!/bin/sh
# Run after numbered SQL migrations and only with the dedicated auth migrator URL.
set -eu
cd "$(dirname "$0")/.."

# Read only the required keys from .env. Do not source .env as SMTP_FROM may
# contain spaces and shell metacharacters, and env files are not shell scripts.
if [ -z "${AUTH_MIGRATION_URL:-}" ] && [ -f .env ]; then
  AUTH_MIGRATION_URL=$(sed -n 's/^AUTH_MIGRATION_URL=//p' .env | tail -n 1)
  export AUTH_MIGRATION_URL
fi
if [ -z "${DATABASE_URL:-}" ] && [ -f .env ]; then
  DATABASE_URL=$(sed -n 's/^DATABASE_URL=//p' .env | tail -n 1)
  export DATABASE_URL
fi

: "${AUTH_MIGRATION_URL:?Set AUTH_MIGRATION_URL in the shell or root .env file}"
: "${DATABASE_URL:?Set DATABASE_URL to the database administrator connection}"

export AUTH_DATABASE_URL="$AUTH_MIGRATION_URL"

# Better Auth issues CREATE SCHEMA IF NOT EXISTS even though authn is created
# by the numbered migrations. PostgreSQL still checks database CREATE
# privilege for that statement. Grant it only for this migration, then revoke
# it on success or failure. The migrator already has CREATE on schema authn.
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "GRANT CREATE ON DATABASE orbit TO orbit_migrator"

cleanup() {
  status=$?
  trap - EXIT
  if ! psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "REVOKE CREATE ON DATABASE orbit FROM orbit_migrator"; then
    echo "Failed to revoke temporary database CREATE privilege from orbit_migrator." >&2
    status=1
  fi
  exit "$status"
}
trap cleanup EXIT

npx --yes auth@1.7.32 migrate --config apps/api/src/auth.ts --yes
