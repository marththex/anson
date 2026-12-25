# syntax=docker/dockerfile:1
# Multi-stage image for Anson (design 17.2). Node 24 is the production runtime.

FROM node:26-bookworm-slim AS deps
WORKDIR /app
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY package.json package-lock.json ./
# --ignore-scripts skips native install scripts (onnxruntime-node, sharp); the build needs none.
RUN npm ci --ignore-scripts

FROM deps AS build
COPY index.html vite.config.ts tsconfig.base.json tsconfig.server.json tsconfig.web.json ./
COPY src src
RUN npm run build

FROM node:26-bookworm-slim AS prod-deps
WORKDIR /app
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:26-bookworm-slim AS runtime
# Phase 1 installs Chromium for later PDF export; the apt line grows in Phase 4.
RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium fonts-liberation fonts-noto-color-emoji tini ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir /data && chown node:node /data
ENV NODE_ENV=production CHROMIUM_PATH=/usr/bin/chromium ANSON_DATA_DIR=/data PORT=3000 HOST=0.0.0.0 HOME=/tmp
WORKDIR /app
COPY --from=prod-deps /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY migrations migrations
COPY package.json .
USER node
VOLUME /data
EXPOSE 3000
ENTRYPOINT ["tini", "--"]
CMD ["node", "dist/server/main.js", "serve"]
