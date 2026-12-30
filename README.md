# ORBIT

Your digital life. Your context. Your control.

Starter base for Web V1. Database security layer and docs only; no app code yet. The first product milestone is the local extraction benchmark in `benchmarks/extraction/`.
**The SQL and TypeScript here have not been run or type-checked.**

## Start (Termux)
    pkg install postgresql nodejs
    initdb $PREFIX/var/lib/postgresql   # first time only
    pg_ctl -D $PREFIX/var/lib/postgresql start
    createdb orbit
    DATABASE_URL=postgresql:///orbit sh scripts/db.sh

## Start (Docker)
    docker compose up -d
    DATABASE_URL=postgresql://postgres:dev@127.0.0.1:5432/orbit sh scripts/db.sh

Use a throwaway database. The migration runs once.

## Read in order
AGENTS.md, docs/DECISIONS.md, docs/PRODUCT.md, docs/TASKS.md, benchmarks/extraction/README.md, then docs/ARCHITECTURE.md (legacy draft; not authoritative).
