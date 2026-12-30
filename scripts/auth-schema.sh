#!/bin/sh
# Run after numbered SQL migrations and only with the dedicated auth migrator URL.
set -eu
cd "$(dirname "$0")/.."

# Read only this one key from .env. Do not source .env as SMTP_FROM may contain
# spaces and shell metacharacters, and env files are not shell scripts.
if [ -z "${AUTH_MIGRATION_URL:-}" ] && [ -f .env ]; then
  AUTH_MIGRATION_URL=$(sed -n 's/^AUTH_MIGRATION_URL=//p' .env | tail -n 1)
  export AUTH_MIGRATION_URL
fi

: "${AUTH_MIGRATION_URL:?Set AUTH_MIGRATION_URL in the shell or root .env file}"
export AUTH_DATABASE_URL="$AUTH_MIGRATION_URL"
npx --yes auth@1.7.32 migrate --config apps/api/src/auth.ts --yes
