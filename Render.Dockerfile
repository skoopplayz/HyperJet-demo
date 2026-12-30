# syntax=docker/dockerfile:1
#
# HyperJet-demo: material demo image for Render.
#
# The proxy engine comes from the public HyperJet repository, pinned to one
# commit for repeatable builds. The Material UI front-end in ./overlay is
# copied over the upstream web shell before the web bundle is prepared.
# Stages:
#   1. Download and unpack the pinned HyperJet source archive.
#   2. Build the Rust epoxy-server Wisp backend.
#   3. Build the Node web shell, apply ./overlay, and prepare Scramjet.
#   4. Copy the Caddy binary.
#   5. Final image runs Node (port 18080) and epoxy-server (port 4000) behind
#      Caddy on Render's $PORT.

ARG HYPERJET_REPO=https://github.com/skoopplayz/HyperJet
ARG HYPERJET_REF=b9a407e35c0943ac66827bd30deb1c51b22cde04

FROM debian:bookworm-slim AS source
ARG HYPERJET_REPO
ARG HYPERJET_REF
RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates curl \
	&& rm -rf /var/lib/apt/lists/*
RUN mkdir -p /tmp/hyperjet \
	&& curl -fsSL "${HYPERJET_REPO%.git}/archive/${HYPERJET_REF}.tar.gz" -o /tmp/hyperjet.tar.gz \
	&& tar -xzf /tmp/hyperjet.tar.gz --strip-components=1 -C /tmp/hyperjet

FROM rust:1-bookworm AS epoxy-builder
WORKDIR /src
COPY --from=source /tmp/hyperjet/services/epoxy-tls/Cargo.toml services/epoxy-tls/Cargo.lock ./
COPY --from=source /tmp/hyperjet/services/epoxy-tls/server ./server
COPY --from=source /tmp/hyperjet/services/epoxy-tls/wisp ./wisp
RUN cargo build --release --locked -p epoxy-server

FROM node:24-bookworm-slim AS web-builder
WORKDIR /app
COPY --from=source /tmp/hyperjet/apps/web/package.json ./package.json
COPY --from=source /tmp/hyperjet/apps/web/package-lock.json ./package-lock.json
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY --from=source /tmp/hyperjet/apps/web/ ./
COPY hyperjet-logo.png ./public/hyperjet-logo.png
COPY overlay/apps/web/public/ ./public/
COPY overlay/patch-shell.mjs /tmp/patch-shell.mjs
RUN node /tmp/patch-shell.mjs ./public/index.js \
	&& npm run prepare:scramjet

FROM caddy:2.11.9 AS caddy-bin

FROM node:24-bookworm-slim
RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates curl \
	&& rm -rf /var/lib/apt/lists/*

COPY --from=caddy-bin /usr/bin/caddy /usr/local/bin/caddy
COPY --from=epoxy-builder /src/target/release/epoxy-server /usr/local/bin/epoxy-server

WORKDIR /srv/hyperjet
COPY --from=web-builder /app/package.json ./package.json
COPY --from=web-builder /app/node_modules ./node_modules
COPY --from=web-builder /app/public ./public
COPY --from=web-builder /app/src ./src

COPY --from=source /tmp/hyperjet/infra/epoxy/config.toml /etc/hyperjet/epoxy.toml
COPY --from=source /tmp/hyperjet/infra/render/Caddyfile /etc/hyperjet/Caddyfile
COPY --from=source /tmp/hyperjet/infra/render/start.sh /usr/local/bin/hyperjet-start
RUN chmod +x /usr/local/bin/hyperjet-start

ENV NODE_ENV=production
ENV HOME=/tmp
USER node

# Render injects PORT. Caddy listens on it; Node listens internally on 18080.
EXPOSE 10000

CMD ["/usr/local/bin/hyperjet-start"]
