FROM node:22-bookworm-slim AS build
WORKDIR /repo
COPY . .
RUN npm ci --no-audit --no-fund
RUN npm run build:worker

FROM node:22-bookworm-slim
ENV NODE_ENV=production
ENV PORT=8080
WORKDIR /opt/orbit/parser
COPY apps/parser-sandbox/runtime-package.json ./package.json
RUN npm install --omit=dev --no-audit --no-fund
COPY --from=build --chown=65532:65532 /repo/apps/worker/dist/parser-child.js ./parser-child.js
COPY --from=build --chown=65532:65532 /repo/apps/worker/dist/parser-sandbox-client.js ./parser-sandbox-client.js
COPY --chown=65532:65532 apps/parser-sandbox/server.mjs ./server.mjs
COPY --chown=65532:65532 apps/parser-sandbox/ci-client.mjs ./ci-client.mjs
RUN chown -R 65532:65532 /opt/orbit/parser
USER 65532:65532
EXPOSE 8080
CMD ["node", "server.mjs"]
