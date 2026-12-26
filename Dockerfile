# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183

# Node 24 LTS (bookworm-slim) multi-arch OCI index (linux/arm64 + linux/amd64)
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS base
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@12.31.0+sha512.90cdfee8c65ef9820815252693b0ca14d16bb15283fb5729d82b37dc33c46f69a0dc2539c0cca8a7f737a5a1e20a351d630611ce0809504f824daa7e36f4b9d0 --activate

FROM base AS builder
WORKDIR /src

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json tsconfig.json ./
COPY shared/package.json ./shared/package.json
COPY server/package.json ./server/package.json
COPY web/package.json ./web/package.json

RUN pnpm install --frozen-lockfile --ignore-scripts

COPY shared ./shared
COPY server ./server
COPY web ./web

ARG GIT_SHA=dev
ENV GIT_SHA=${GIT_SHA}

RUN pnpm --filter @sql-scratchpad/shared build && \
    pnpm --filter @sql-scratchpad/server build && \
    pnpm --filter @sql-scratchpad/web build

FROM base AS prod-deps
WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY shared/package.json ./shared/package.json
COPY server/package.json ./server/package.json
COPY web/package.json ./web/package.json

RUN pnpm --filter @sql-scratchpad/server... install --frozen-lockfile --prod --ignore-scripts

FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS runtime

# Release builds pass APT_REFRESH=<run id>, so this layer never comes from an old
# cache and Debian fixes published after the base digest land in every release.
# npm, yarn and corepack ship with the Node base but the app never runs them; removing
# them drops their bundled dependencies (tar, undici, …) from the image.
ARG APT_REFRESH=unset
RUN set -eu ; \
    echo "apt refresh: ${APT_REFRESH}" ; \
    apt-get update ; \
    apt-get -y upgrade ; \
    rm -rf /var/lib/apt/lists/* ; \
    rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v* ; \
    rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /usr/local/bin/yarn /usr/local/bin/yarnpkg

WORKDIR /app

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=5050

COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/server/node_modules ./server/node_modules
COPY --from=builder /src/shared/package.json ./shared/package.json
COPY --from=builder /src/shared/dist ./shared/dist
COPY --from=builder /src/server/package.json ./server/package.json
COPY --from=builder /src/server/datasets.json ./server/datasets.json
COPY --from=builder /src/server/dist ./server/dist
COPY --from=builder /src/web/dist ./web/dist

USER node
EXPOSE 5050

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:5050/api/health').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

# Node sizes its heap by the memory of the host, not of the container, and then
# collects garbage too late for mem_limit 192m (deploy/docker-compose.yml).
CMD ["node", "--max-semi-space-size=4", "--max-old-space-size=128", "server/dist/server.js"]
