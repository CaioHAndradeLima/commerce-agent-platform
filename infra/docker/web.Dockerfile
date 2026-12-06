# syntax=docker/dockerfile:1
# React build → official nginx image; /v1 proxied to agent-api (same path rule as the AWS ALB).

FROM node:24-slim AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm fetch
COPY . .
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --offline --frozen-lockfile --filter "@commerce/web..."
RUN pnpm --filter @commerce/web build

FROM nginx:stable-alpine
ENV AGENT_API_UPSTREAM=http://agent-api:8020
COPY infra/docker/nginx/default.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /repo/apps/web/dist /usr/share/nginx/html
EXPOSE 3000
