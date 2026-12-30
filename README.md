# HyperJet-demo

A polished Google Material 3 demo of HyperJet, built for Northflank.

This repository contains the demo front-end overlay and all build/deploy files.
During the Docker build, it downloads the proxy engine from the public
[`skoopplayz/HyperJet`](https://github.com/skoopplayz/HyperJet) repository at a
pinned commit, copies the Material UI files from `overlay/` into
`apps/web/public/`, and packages Caddy, epoxy-server, the suggestions API, and
optional userspace VPN tools in one image.

## What is included

- `Northflank.Dockerfile` — builds the Rust Wisp backend, the Node web shell,
  Scramjet, and the VPN/suggestions runtime, then serves everything behind
  Caddy on port `10000` (`$PORT`).
- `northflank.json` — Northflank GitOps template that creates a project and a
  Combined Service named `hyperjet-demo`, with public HTTP port `10000` and
  HTTP health checks on `/healthz`.
- `hyperjet-logo.png` — the uploaded HyperJet logo, copied into
  `apps/web/public/hyperjet-logo.png` and shown on the start page.
- `overlay/apps/web/public/` — Material 3 front-end files:
  - `index.html` — Material 3 layout using **Google Sans** for all text and
    **Material Icons Round** for icons. The top-left brand icon is removed;
    navigation starts with the Back button.
  - `index.css` — Material 3 light/dark tokens, ambient start-page backdrop,
    search bars, suggestion dropdown, chips, side sheet, and responsive layout.
  - `hyperjet-ui.js` — live DuckDuckGo search suggestions in the start page and
    address bar (keyboard navigation + click), plus the network/VPN status chip
    and Settings network card backed by `/api/egress`.
  - `hyperjet-mark.svg` — favicon.
- `overlay/northflank/` — runtime files used inside the container:
  - `start.sh` — starts the VPN profile, wireproxy (if needed), suggestions API,
    web shell, epoxy-server, and Caddy, then waits on Caddy.
  - `vpn-setup.mjs` — resolves `VPN_PROFILE` (`direct`, `socks5`, `warp`,
    `mullvad`, `custom`, or any profile file) and generates a wireproxy config.
  - `api-server.mjs` — `/api/suggest` (DuckDuckGo autocomplete through the active
    egress) and `/api/egress` (public status JSON).
  - `Caddyfile` — `/api/*` → `18081`, `/wisp/*` → `4000`, `/healthz` → `ok`,
    everything else → `18080`.
- `overlay/patch-shell.mjs` — removes the top-left brand icon code from the
  upstream `index.js` and keeps the Material Icons Round icon on the
  Compatibility Mode link.
- `Makefile` — short local Docker commands.

## How the container is laid out

| Process | Address | Purpose |
| --- | --- | --- |
| Caddy | `0.0.0.0:10000` (`$PORT`) | Public HTTP front door; Northflank terminates TLS |
| Node web shell | `127.0.0.1:18080` | Serves the demo UI and static assets |
| epoxy-server | `127.0.0.1:4000` | Wisp proxy backend; uses `SOCKS5_URL` for egress |
| Suggestions API | `127.0.0.1:18081` | `/api/suggest` and `/api/egress` |
| wireproxy | `127.0.0.1:25344` | Userspace WireGuard → local SOCKS5, only when a VPN profile is active |

When a WireGuard profile is active, `SOCKS5_URL=socks5://127.0.0.1:25344` is
exported to epoxy-server and the suggestions API. DuckDuckGo suggestions are
fetched **server-side through the active egress**: through wireproxy when WARP,
Mullvad, or another WireGuard profile is active, through `SOCKS5_URL` when an
external SOCKS5 proxy is configured, or directly from the container otherwise.
The browser never calls DuckDuckGo directly.

## VPN profiles

`VPN_PROFILE` chooses the egress mode. No extra setup is needed for `direct`.

| `VPN_PROFILE` | What it does | Required settings |
| --- | --- | --- |
| empty / `auto` | Uses `SOCKS5_URL` if set, otherwise direct | none |
| `direct` | Container network directly (ignores `SOCKS5_URL`) | none |
| `socks5` | Uses an external SOCKS5 proxy | `SOCKS5_URL` |
| `warp` | Cloudflare WARP WireGuard through `wgcf` + `wireproxy` | none (auto-registers) |
| `mullvad` | Mullvad WireGuard config through `wireproxy` | `MULLVAD_WG_CONF_B64` or `/etc/hyperjet/vpn/mullvad.conf` |
| `custom` | Your own WireGuard config through `wireproxy` | `VPN_WG_CONF_B64`, `VPN_WG_CONF`, or `/etc/hyperjet/vpn/custom.conf` |
| `<name>` | Any WireGuard config file | `/etc/hyperjet/vpn/<name>.conf` or `VPN_WG_CONF` |

### Cloudflare WARP (easiest)

Set `VPN_PROFILE=warp`. On startup, `wgcf` registers a free WARP account (or
reuses an existing account in `VPN_STATE_DIR`) and generates a WireGuard
profile. `vpn-setup.mjs` adds the local SOCKS5 listener and starts wireproxy.

Optional WARP variables:

- `WARP_LICENSE_KEY` — apply a WARP+ license key to the wgcf account.
- `WARP_ENDPOINT` — override the WireGuard `Endpoint` (for example
  `engage.cloudflareclient.com:2408`).
- `VPN_STATE_DIR` — persist the wgcf account between restarts (default
  `/tmp/hyperjet/vpn`; `/tmp` is ephemeral).

### Mullvad

1. In your Mullvad account, create and download a **WireGuard configuration**
   (not OpenVPN). Pick a server/location in the Mullvad app or website.
2. Set `VPN_PROFILE=mullvad` and provide the config in one of these ways:
   - **Recommended on Northflank:** base64-encode the `.conf` file and set
     `MULLVAD_WG_CONF_B64` as a secret environment/argument override:

     ```sh
     base64 < mullvad.conf | tr -d '\n'    # Linux
     base64 < mullvad.conf                 # macOS
     ```

     Set the output as `MULLVAD_WG_CONF_B64` in Northflank. Do not commit it.
   - **Local Docker:** mount the file read-only and make sure it is readable by
     the container's `node` user (UID 1000):

     ```sh
     chmod 644 mullvad.conf
     docker run --rm -p 10000:10000 -e PORT=10000 \
       -e VPN_PROFILE=mullvad \
       -v "$PWD/mullvad.conf:/etc/hyperjet/vpn/mullvad.conf:ro" \
       hyperjet-demo
     ```

     Northflank secret files are mounted root-owned; if the container user
     cannot read one, use `MULLVAD_WG_CONF_B64` instead.
   - `VPN_WG_CONF=/path/to/mullvad.conf` also works when the file is readable.

The setup script removes wg-quick-only fields (`Table`, `PostUp`, `PreDown`,
`SaveConfig`, comments), keeps the standard `Interface`/`Peer` fields, and
appends `[Socks5] BindAddress = 127.0.0.1:25344` for wireproxy.

### Custom profiles and external SOCKS5

- Any readable WireGuard config works with `VPN_PROFILE=custom` plus
  `VPN_WG_CONF_B64` (or `VPN_WG_CONF`), or upload
  `/etc/hyperjet/vpn/<name>.conf` and set `VPN_PROFILE=<name>`.
- For a standard SOCKS5 proxy instead of WireGuard, set
  `SOCKS5_URL=socks5://user:pass@host:1080` (optionally `VPN_PROFILE=socks5`).
  Both proxy traffic and DuckDuckGo suggestions use it.

### VPN limits

- wireproxy provides a userspace WireGuard tunnel and local SOCKS5 listener; it
  does **not** create a TUN interface, so no `NET_ADMIN` capability is needed.
- **Wireproxy carries TCP only.** UDP traffic from proxied pages is not carried
  through the WARP/Mullvad tunnel. Cloudflare WARP, Mullvad, and this container
  still use TCP for normal browsing and suggestions; QUIC/HTTP3 falls back to
  TCP where the client allows it.
- If an explicit VPN profile cannot start (missing Mullvad config, wireproxy
  error, etc.), the container exits with a clear log instead of silently falling
  back to direct egress.
- The wireproxy config is validated with `wireproxy -n` during startup. The VPN
  handshake itself depends on the host allowing outbound UDP (WireGuard port
  `2408` for WARP, `51820`/custom for Mullvad).

### Other runtime variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `10000` | Caddy public listen port inside the container |
| `VPN_PROFILE` | `direct` | Egress profile described above |
| `SOCKS5_URL` | empty | External SOCKS5 URL (or local wireproxy URL when a VPN profile is active) |
| `VPN_SOCKS_PORT` | `25344` | Local wireproxy SOCKS5 port |
| `VPN_DIR` | `/etc/hyperjet/vpn` | Folder searched for `<name>.conf` profile files |
| `VPN_STATE_DIR` | `/tmp/hyperjet/vpn` | Writable folder for generated WARP/wireproxy files |
| `WARP_LICENSE_KEY` | empty | Optional WARP+ license key |
| `WARP_ENDPOINT` | wgcf default | Optional WARP WireGuard endpoint override |
| `RUST_LOG` | `info` | epoxy-server log level |
| `API_PORT` | `18081` | Internal suggestions API port |

## Deploy on Northflank

Northflank gives you a public HTTPS URL such as
`https://hyperjet-demo--<code>.code.run`. The container listens on plain HTTP
port `10000`; Northflank terminates TLS.

### Option A — GitOps template (`northflank.json`)

1. Make sure the repository is on GitHub at
   `https://github.com/skoopplayz/HyperJet-demo` and connected in Northflank
   (the template uses `accountLogin: skoopplayz`; if Northflank asks, connect
   that GitHub account or pick the repo when prompted).
2. In Northflank, open **Templates**, choose **Create template**, and select
   **GitOps** / create from a Git repository.
3. Use branch `main` and template path `/northflank.json`. Name the template
   (for example `HyperJet Demo`).
4. Review the template arguments and override what you need:
   - `VPN_PROFILE`: `direct` (default), `warp`, `mullvad`, etc.
   - `MULLVAD_WG_CONF_B64`: leave empty for direct/WARP; for Mullvad paste the
     base64 config as a **secret argument override** (stored securely by
     Northflank, not in Git).
   - `WARP_LICENSE_KEY`, `SOCKS5_URL`: optional secret argument overrides.
   - `PROJECT_NAME`, `SERVICE_PLAN` (`nf-compute-100-1` by default), and the
     health-check arguments already have defaults in the file.
5. Run the template. It creates the `HyperJet Demo` project in `europe-west`
   with a Combined Service `hyperjet-demo`:
   - Build: BuildKit, `/Northflank.Dockerfile`, build plan `nf-compute-400-16`
   - Deploy: 1 instance, `nf-compute-100-1` (1 vCPU / 1 GiB), ephemeral storage
     1024 MB
   - Port: internal `10000`, protocol `HTTP`, public, Northflank domain enabled
   - Health checks: HTTP readiness and liveness probes on `/healthz` port `10000`
6. Open the service URL from the Northflank dashboard when the first build
   finishes. First builds take several minutes (Rust release build + npm install
   + Docker layers).

The GitOps template was validated locally against Northflank's published
template JSON schema. Northflank's schema requires health-check path/port/
success-threshold values to come through template arguments, so the defaults
are exposed as `HEALTH_PATH`, `HEALTH_PORT`, and `HEALTH_SUCCESS_THRESHOLD`; keep
them at `/healthz`, `10000`, and `1`.

### Option B — Manual Combined Service

Use this if you prefer the dashboard, or if you want to adjust settings after
GitOps:

1. Create a project (for example `HyperJet Demo`, region `europe-west`).
2. Add a **Combined Service** and connect repository
   `https://github.com/skoopplayz/HyperJet-demo`, branch `main`.
3. Build settings: Dockerfile build, Dockerfile path `/Northflank.Dockerfile`,
   build working directory `/`, plan `nf-compute-400-16` (a build-capable plan).
4. Deploy settings: 1 instance, plan `nf-compute-100-1` (or `nf-compute-50` for
   a smaller sandbox), ephemeral storage `1024` MB.
5. Ports: add an **HTTP** port named `web`, internal port `10000`, public.
   Northflank does not inject a `PORT` variable for this image, so either keep
   `PORT=10000` in the environment or rely on the image's default `10000`.
6. Health checks: add HTTP readiness and liveness probes, port `10000`, path
   `/healthz`.
7. Environment variables / secrets:
   - `PORT=10000`
   - `RUST_LOG=info`
   - `VPN_PROFILE=direct` (or `warp` / `mullvad` / `socks5`)
   - For Mullvad: `MULLVAD_WG_CONF_B64=<base64 config>` as a secret
   - Optional: `WARP_LICENSE_KEY`, `WARP_ENDPOINT`, `SOCKS5_URL`,
     `VPN_STATE_DIR`
8. Deploy and open the generated Northflank HTTPS domain. The dashboard's
   health checks should show `/healthz` returning `200 ok`. The demo settings
   panel and `/api/egress` show the active profile.

Northflank's free **Developer Sandbox** plan supports 2 services and requires a
payment method on file. If the sandbox plan does not allow `nf-compute-100-1`
in your region, choose an available small deployment plan when creating or
patching the service.

## Build and run locally with Docker

You need Docker. From this repository folder:

```sh
docker build -f Northflank.Dockerfile -t hyperjet-demo .
docker run --rm --name hyperjet-demo -p 10000:10000 -e PORT=10000 hyperjet-demo
```

Or use the Makefile:

```sh
make build
make run
```

Open <http://localhost:10000>. Check the health endpoint at
<http://localhost:10000/healthz> (it returns `ok`), the suggestions API at
<http://localhost:10000/api/suggest?q=hyperjet>, and the active profile at
<http://localhost:10000/api/egress>.

Examples with egress profiles:

```sh
# Cloudflare WARP (auto-registers with wgcf on startup)
docker run --rm --name hyperjet-demo -p 10000:10000 -e PORT=10000 \
  -e VPN_PROFILE=warp hyperjet-demo

# Mullvad with a base64 WireGuard config
docker run --rm --name hyperjet-demo -p 10000:10000 -e PORT=10000 \
  -e VPN_PROFILE=mullvad \
  -e MULLVAD_WG_CONF_B64="$(base64 < mullvad.conf | tr -d '\n')" \
  hyperjet-demo

# External SOCKS5 proxy
docker run --rm --name hyperjet-demo -p 10000:10000 -e PORT=10000 \
  -e SOCKS5_URL=socks5://user:pass@host:1080 hyperjet-demo
```

With the Makefile, pass extra environment flags through `DOCKER_ENV`:

```sh
make run VPN_PROFILE=warp
make run VPN_PROFILE=mullvad \
  DOCKER_ENV="-e VPN_PROFILE=mullvad -e MULLVAD_WG_CONF_B64=$(base64 < mullvad.conf | tr -d '\n')"
```

Stop the container with `docker stop hyperjet-demo` or `make stop`.

## Update the demo front-end

Edit files in `overlay/apps/web/public/` and push. Northflank rebuilds on the
next commit or deploy. To move to a newer engine commit, change the
`HYPERJET_REF` default in `Northflank.Dockerfile` to the new commit SHA from
`skoopplayz/HyperJet`.

## Manual front-end development without Docker (optional)

The Docker image is the supported build. For front-end development you can copy
the overlay into a clone of `HyperJet` and run the web shell plus the
suggestions API separately:

```sh
git clone https://github.com/skoopplayz/HyperJet.git
cp overlay/apps/web/public/index.html overlay/apps/web/public/index.css \
   overlay/apps/web/public/hyperjet-ui.js overlay/apps/web/public/hyperjet-mark.svg \
   HyperJet/apps/web/public/
cp hyperjet-logo.png HyperJet/apps/web/public/hyperjet-logo.png
node overlay/patch-shell.mjs HyperJet/apps/web/public/index.js
cd HyperJet/apps/web
npm ci
npm run prepare:scramjet
npm start
```

In another terminal, run the suggestions API and expose it at `/api/*` through
your local proxy/Caddy (see `overlay/northflank/Caddyfile` and
`overlay/northflank/api-server.mjs`). Without the API, the UI simply hides the
suggestions dropdown and shows the egress card as unavailable.
