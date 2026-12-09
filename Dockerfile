# OrbitPlay API + worker image (I-01). Two runnable targets from one build:
#
#   docker build --target api    -t orbitplay-api .
#   docker build --target worker -t orbitplay-worker .
#
# Migrations run from the api image before a release:
#   docker run --rm --env-file .env orbitplay-api node dist/infra/database/migrate.js
#
# Configuration comes only from environment variables (src/config/env.schema.ts
# validates them on boot); no .env file is copied into the image.

# Same Node major as .nvmrc / package.json engines. Pinned by digest so every
# build starts from the same bytes; bump tag and digest together.
ARG NODE_IMAGE=node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb

# --- base: pnpm through corepack (version from package.json "packageManager") ---
FROM ${NODE_IMAGE} AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app

# --- build: every dependency, compile TypeScript to dist/ ---
FROM base AS build
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json nest-cli.json ./
COPY src ./src
RUN pnpm build

# --- prod-deps: production dependencies only, from the frozen lockfile ---
FROM base AS prod-deps
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod

# --- runtime: what both targets share; non-root, NODE_ENV=production ---
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --chown=node:node package.json ./
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
# Migration files (generated + manual), read by dist/infra/database/migrate.js.
COPY --chown=node:node drizzle ./drizzle
# The image's built-in unprivileged user (uid 1000).
USER node

# --- worker: BullMQ processes (builds, media, sessions, reports) ---
FROM runtime AS worker
# Heap ceiling for the worker (unzipping web builds, ffmpeg output, ClamAV
# streaming). Keep it below the container memory limit, leaving room for
# ffmpeg, which runs as a child process: e.g. --memory=1536m with 1024 here.
ENV WORKER_MAX_OLD_SPACE_MB=1024
# No HTTP port to probe: the process exits on a fatal error and the
# orchestrator restarts it.
HEALTHCHECK NONE
CMD ["sh", "-c", "exec node --max-old-space-size=${WORKER_MAX_OLD_SPACE_MB} dist/workers/main.worker.js"]

# --- api: HTTP + Socket.IO (default target) ---
FROM runtime AS api
EXPOSE 3000
# Liveness (B-09 / ORB-189): GET /health is trivial — it answers 200 while the
# process is up and touches NO dependency. That's deliberate for a restart
# probe: a Postgres/Redis/storage outage must not make the orchestrator kill
# every replica. Routing traffic is gated separately by readiness
# (GET /health/ready, 503 when a dependency is down) via the orchestrator's
# readinessProbe / load balancer, not by this HEALTHCHECK.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
CMD ["node", "dist/main.js"]
