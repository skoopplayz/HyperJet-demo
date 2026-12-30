#!/bin/sh
# HyperJet single-container entrypoint for Northflank.
#
# Services in this container:
#   Caddy            0.0.0.0:$PORT (default 10000), public HTTP port
#   Node web shell   127.0.0.1:18080
#   epoxy-server     127.0.0.1:4000, Wisp proxy backend
#   suggest API      127.0.0.1:18081, /api/suggest + /api/egress
#   wireproxy        127.0.0.1:25344, only when a WireGuard VPN profile is active
set -eu

RUNTIME_DIR="${HYPERJET_RUNTIME_DIR:-/tmp/hyperjet}"
STATE_DIR="${VPN_STATE_DIR:-$RUNTIME_DIR/vpn}"
mkdir -p "$RUNTIME_DIR" "$STATE_DIR"
PORT="${PORT:-10000}"
export PORT
export HYPERJET_RUNTIME_DIR="$RUNTIME_DIR"
export VPN_STATE_DIR="$STATE_DIR"

CADDY_PID=""
WEB_PID=""
EPOXY_PID=""
API_PID=""
VPN_PID=""

cleanup() {
	trap - INT TERM EXIT
	kill ${CADDY_PID:-} ${WEB_PID:-} ${EPOXY_PID:-} ${API_PID:-} ${VPN_PID:-} 2>/dev/null || true
	wait 2>/dev/null || true
}
trap cleanup INT TERM
trap cleanup EXIT

wait_http() {
	url="$1"
	name="$2"
	i=0
	while [ "$i" -lt 60 ]; do
		if node -e 'fetch(process.argv[1]).then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))' "$url" >/dev/null 2>&1; then
			return 0
		fi
		i=$((i + 1))
		sleep 0.5
	done
	echo "[hyperjet] $name did not become ready at $url" >&2
	return 1
}

echo "[hyperjet] preparing VPN / egress profile (${VPN_PROFILE:-auto})"
node /etc/hyperjet/northflank/vpn-setup.mjs

set -a
# shellcheck disable=SC1091
. "$RUNTIME_DIR/vpn-env.sh"
set +a

if [ -n "${WIREPROXY_CONFIG:-}" ]; then
	echo "[hyperjet] starting wireproxy for ${HYPERJET_VPN_LABEL:-VPN} on 127.0.0.1:${HYPERJET_VPN_PORT:-25344}"
	wireproxy -c "$WIREPROXY_CONFIG" -s >"$RUNTIME_DIR/wireproxy.log" 2>&1 &
	VPN_PID=$!
	echo "$VPN_PID" > "$RUNTIME_DIR/wireproxy.pid"
	i=0
	while [ "$i" -lt 75 ]; do
		if ! kill -0 "$VPN_PID" 2>/dev/null; then
			echo "[hyperjet] wireproxy exited before opening its SOCKS5 port" >&2
			cat "$RUNTIME_DIR/wireproxy.log" 2>/dev/null || true
			exit 1
		fi
		if node -e 'const net=require("net");const s=net.connect({host:"127.0.0.1",port:Number(process.argv[1])});s.once("connect",()=>{s.destroy();process.exit(0)});s.once("error",()=>process.exit(1));setTimeout(()=>process.exit(1),400);' "${HYPERJET_VPN_PORT:-25344}" >/dev/null 2>&1; then
			echo "[hyperjet] wireproxy SOCKS5 is ready"
			break
		fi
		i=$((i + 1))
		sleep 0.2
	done
	if [ "$i" -ge 75 ]; then
		echo "[hyperjet] wireproxy did not open its SOCKS5 port" >&2
		cat "$RUNTIME_DIR/wireproxy.log" 2>/dev/null || true
		exit 1
	fi
fi

echo "[hyperjet] starting suggestions API on 127.0.0.1:18081"
API_HOST=127.0.0.1 API_PORT=18081 HYPERJET_EGRESS_FILE="$RUNTIME_DIR/egress.json" \
	node /etc/hyperjet/northflank/api-server.mjs &
API_PID=$!

echo "[hyperjet] starting web shell on 127.0.0.1:18080"
PORT=18080 HYPERJET_QUIET=1 node /srv/hyperjet/src/index.js &
WEB_PID=$!

# epoxy-server is started and restarted by api-server.mjs so a VPN config
# added in Settings can switch egress without restarting the container.
wait_http "http://127.0.0.1:18080/healthz" "web shell" || exit 1
wait_http "http://127.0.0.1:18081/api/egress" "suggestions API" || exit 1

i=0
while [ "$i" -lt 60 ]; do
	if node -e 'const net=require("net");const s=net.connect({host:"127.0.0.1",port:4000});s.once("connect",()=>{s.destroy();process.exit(0)});s.once("error",()=>process.exit(1));setTimeout(()=>process.exit(1),400);' >/dev/null 2>&1; then
		break
	fi
	i=$((i + 1))
	sleep 0.5
done
if [ "$i" -ge 60 ]; then
	echo "[hyperjet] epoxy-server did not open port 4000" >&2
	exit 1
fi
echo "[hyperjet] epoxy-server is ready on 127.0.0.1:4000"

echo "[hyperjet] starting Caddy on 0.0.0.0:$PORT"
caddy run --config /etc/hyperjet/Caddyfile --adapter caddyfile &
CADDY_PID=$!

# If Caddy exits, stop the container.
wait "$CADDY_PID"
