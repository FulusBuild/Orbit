# syntax=docker/dockerfile:1
# Build all ORBIT workspaces once, then emit a dedicated runtime target per process.
# Secrets must be supplied at runtime; never pass them as build arguments.
FROM node:22-bookworm-slim AS build
WORKDIR /workspace

COPY . .
RUN npm ci --no-audit --no-fund

ARG NEXT_PUBLIC_API_URL=http://localhost:4000
ENV NEXT_PUBLIC_API_URL=${NEXT_PUBLIC_API_URL}
ENV NEXT_TELEMETRY_DISABLED=1

RUN npm run build:api \
 && npm run build:worker \
 && npm run build:web

FROM node:22-bookworm-slim AS runtime-base
WORKDIR /workspace
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV ORBIT_STORAGE_DIR=/var/lib/orbit/storage

COPY --from=build --chown=node:node /workspace /workspace
RUN npm prune --omit=dev --no-audit --no-fund \
 && mkdir -p /var/lib/orbit/storage \
 && chown -R node:node /workspace /var/lib/orbit/storage
USER node

FROM runtime-base AS api
ENV API_HOST=0.0.0.0
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=3s --start-period=15s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:4000/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
CMD ["npm", "run", "start", "--workspace", "@orbit/api"]

FROM runtime-base AS worker
CMD ["npm", "run", "start", "--workspace", "@orbit/worker"]

FROM runtime-base AS web
ENV HOSTNAME=0.0.0.0
ENV PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:3000/').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
CMD ["npm", "run", "start", "--workspace", "@orbit/web"]
