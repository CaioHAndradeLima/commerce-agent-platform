# syntax=docker/dockerfile:1
# One image per Node service: docker build --build-arg SERVICE=agent-api -f infra/docker/Dockerfile .
# Pattern from https://pnpm.io/docker (pnpm fetch + offline frozen install, BuildKit cache mount).

FROM node:24-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable
WORKDIR /repo

FROM base AS deps
ARG SERVICE
# Toolchain only for native fallback builds (better-sqlite3 normally uses a prebuilt binary).
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm fetch
COPY . .
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --offline --frozen-lockfile --filter "@commerce/${SERVICE}..."

FROM base AS runtime
ARG SERVICE
ENV NODE_ENV=production SERVICE=${SERVICE} HOST=0.0.0.0
COPY --from=deps --chown=node:node /repo /repo
WORKDIR /repo/apps/${SERVICE}
USER node
CMD ["node_modules/.bin/tsx", "src/main.ts"]
