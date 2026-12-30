# syntax=docker/dockerfile:1
#
# HyperJet-demo: Material 3 demo image for Northflank.
#
# The proxy engine comes from the public HyperJet repository, pinned to one
# commit for repeatable builds. The Material UI front-end and Northflank
# runtime files in ./overlay are copied over the upstream sources.
#
# Stages:
#   1. Download and unpack the pinned HyperJet source archive.
#   2. Build the Rust epoxy-server Wisp backend.
#   3. Build the Node web shell, apply ./overlay, and prepare Scramjet.
#   4. Download userspace VPN tools: wireproxy (WireGuard -> SOCKS5) and wgcf
#      (Cloudflare WARP registration).
#   5. Copy the Caddy binary.
#   6. Final image runs Caddy on $PORT (default 10000), with Node web shell,
#      epoxy-server, the suggestions API, and an optional VPN tunnel inside.

ARG HYPERJET_REPO=https://github.com/skoopplayz/HyperJet
ARG HYPERJET_REF=b9a407e35c0943ac66827bd30deb1c51b22cde04
ARG WIREPROXY_VERSION=v1.1.3
ARG WGCF_VERSION=v2.3.1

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
COPY --from=source /tmp/hyperjet/services/epoxy-tls/Cargo.toml /src/Cargo.toml
COPY --from=source /tmp/hyperjet/services/epoxy-tls/Cargo.lock /src/Cargo.lock
COPY --from=source /tmp/hyperjet/services/epoxy-tls/server /src/server
COPY --from=source /tmp/hyperjet/services/epoxy-tls/wisp /src/wisp
RUN cargo build --release --locked -p epoxy-server

FROM node:24-bookworm-slim AS web-builder
WORKDIR /app
COPY --from=source /tmp/hyperjet/apps/web/package.json ./package.json
COPY --from=source /tmp/hyperjet/apps/web/package-lock.json ./package-lock.json
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY --from=source /tmp/hyperjet/apps/web/ ./
COPY overlay/apps/web/public/ ./public/
COPY hyperjet.png ./public/hyperjet.png
COPY favicon.png ./public/favicon.png
COPY hyperjet-grey-bg.png ./public/hyperjet-grey-bg.png
COPY overlay/patch-shell.mjs /tmp/patch-shell.mjs
RUN node /tmp/patch-shell.mjs ./public/index.js \
	&& npm run prepare:scramjet

FROM debian:bookworm-slim AS vpn-tools
ARG TARGETARCH
ARG WIREPROXY_VERSION
ARG WGCF_VERSION
RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates curl \
	&& rm -rf /var/lib/apt/lists/*
RUN set -eux; \
	arch="${TARGETARCH:-amd64}"; \
	case "$arch" in amd64|arm64) ;; *) arch="amd64" ;; esac; \
	wgcf_version="${WGCF_VERSION#v}"; \
	curl -fsSL "https://github.com/windtf/wireproxy/releases/download/${WIREPROXY_VERSION}/wireproxy_linux_${arch}.tar.gz" -o /tmp/wireproxy.tar.gz; \
	tar -xzf /tmp/wireproxy.tar.gz -C /usr/local/bin wireproxy; \
	curl -fsSL "https://github.com/ViRb3/wgcf/releases/download/${WGCF_VERSION}/wgcf_${wgcf_version}_linux_${arch}" -o /usr/local/bin/wgcf; \
	chmod +x /usr/local/bin/wireproxy /usr/local/bin/wgcf; \
	test -x /usr/local/bin/wireproxy; \
	test -x /usr/local/bin/wgcf

FROM caddy:2.11.9 AS caddy-bin

FROM node:24-bookworm-slim
RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates \
	&& rm -rf /var/lib/apt/lists/*

COPY --from=caddy-bin /usr/bin/caddy /usr/local/bin/caddy
COPY --from=epoxy-builder /src/target/release/epoxy-server /usr/local/bin/epoxy-server
COPY --from=vpn-tools /usr/local/bin/wireproxy /usr/local/bin/wireproxy
COPY --from=vpn-tools /usr/local/bin/wgcf /usr/local/bin/wgcf

WORKDIR /srv/hyperjet
COPY --from=web-builder /app/package.json ./package.json
COPY --from=web-builder /app/node_modules ./node_modules
COPY --from=web-builder /app/public ./public
COPY --from=web-builder /app/src ./src

COPY --from=source /tmp/hyperjet/infra/epoxy/config.toml /etc/hyperjet/epoxy.toml
COPY overlay/northflank/Caddyfile /etc/hyperjet/Caddyfile
COPY overlay/northflank/ /etc/hyperjet/northflank/
COPY overlay/northflank/start.sh /usr/local/bin/hyperjet-start
RUN chmod +x /usr/local/bin/hyperjet-start /etc/hyperjet/northflank/start.sh \
	&& chmod 644 /etc/hyperjet/Caddyfile /etc/hyperjet/epoxy.toml \
	&& mkdir -p /etc/hyperjet/vpn \
	&& chown -R node:node /etc/hyperjet

ENV NODE_ENV=production
ENV HOME=/tmp
ENV PORT=10000
USER node

# Northflank routes its public HTTP port to this internal port. Caddy also
# defaults to 10000 when PORT is not set.
EXPOSE 10000

HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --retries=3 \
	CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||10000)+'/healthz').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["/usr/local/bin/hyperjet-start"]
