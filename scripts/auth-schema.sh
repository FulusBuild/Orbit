#!/bin/sh
# Run after numbered SQL migrations and only with the dedicated auth migrator URL.
set -eu
cd "$(dirname "$0")/.."
: "${AUTH_MIGRATION_URL:?Set AUTH_MIGRATION_URL to the orbit_migrator connection string}"
export AUTH_DATABASE_URL="$AUTH_MIGRATION_URL"
npx --yes auth@1.7.32 migrate --config apps/api/src/auth.ts --yes
