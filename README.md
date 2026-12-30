# HyperJet-demo

Google Material Design 3 demo of HyperJet, ready for a Render Web Service.

This repository contains the demo front-end overlay and all build files. During
the Docker build, it downloads the proxy engine from the public
[`skoopplayz/HyperJet`](https://github.com/skoopplayz/HyperJet) repository at a
pinned commit and copies the Material UI files from `overlay/` into
`apps/web/public/`.

## What is included

- `Render.Dockerfile` — builds the Rust Wisp backend, the Node web shell,
  Scramjet, and serves everything behind Caddy on Render's `$PORT`.
- `render.yaml` — Render Blueprint for a free Docker web service named
  `hyperjet-demo`.
- `hyperjet-logo.png` — the blue HyperJet sticker logo, copied into
  `apps/web/public/hyperjet-logo.png` during the Docker build and shown on the
  start page.
- `overlay/apps/web/public/` — Material UI front-end files:
  - `index.html` — Material 3 layout with Roboto and Material Symbols Rounded.
    The top-left brand icon is removed; navigation starts with the Back button.
  - `index.css` — Material 3 light/dark tokens, search bars, buttons, side sheet.
  - `hyperjet-mark.svg` — favicon.
- `overlay/patch-shell.mjs` — removes the top-left brand icon code from the
  upstream `index.js` and keeps the Material Symbols icon on the Compatibility
  Mode link. The Docker build runs it before preparing Scramjet.
- `Makefile` — short local Docker commands.

## Build and run locally

You need Docker. From this repository folder:

```sh
docker build -f Render.Dockerfile -t hyperjet-demo .
docker run --rm --name hyperjet-demo -p 10000:10000 -e PORT=10000 hyperjet-demo
```

Or use the Makefile:

```sh
make build
make run
```

Open <http://localhost:10000>. Check the health endpoint at
<http://localhost:10000/healthz> (it returns `ok`).

To test IP masking, pass a SOCKS5 URL:

```sh
docker run --rm --name hyperjet-demo -p 10000:10000 -e PORT=10000 \
  -e SOCKS5_URL=socks5://user:pass@host:1080 hyperjet-demo
```

Stop the container with `docker stop hyperjet-demo` or `make stop`.

## Deploy on Render

### Option A — Blueprint

1. Push this repository to GitHub.
2. In Render, choose **New > Blueprint** and select this repository.
3. Render reads `render.yaml`, builds `./Render.Dockerfile`, and checks
   `/healthz`.

### Option B — Web Service

1. In Render, choose **New > Web Service** and connect this repository.
2. Set **Language/Runtime** to **Docker**.
3. Set **Dockerfile Path** to `./Render.Dockerfile`.
4. Set **Health Check Path** to `/healthz`.
5. Choose the Free plan and deploy.

Render injects `PORT` automatically. The first build takes several minutes
(Rust release build + npm install + Docker layers).

Optional environment variables:

| Variable | Purpose |
| --- | --- |
| `SOCKS5_URL` | Send proxy egress through a SOCKS5 proxy. Leave empty to use Render's IP directly. |
| `RUST_LOG` | Backend log level. Default: `info`. |
| `HYPERJET_REF` | Build argument, not a runtime variable: change the default in `Render.Dockerfile` to pin a different HyperJet commit, branch, or tag. |

On the free plan the service sleeps after idle time, so the first visit can take
about a minute to wake up. The optional Neko compatibility desktop does not run
in this single-container demo; `/compat/` shows the setup help page instead.

## Update the demo front-end

Edit files in `overlay/apps/web/public/` and push. Render rebuilds on the next
deploy. To move to a newer engine commit, change the `HYPERJET_REF` default in
`Render.Dockerfile` to the new commit SHA from `skoopplayz/HyperJet`.

## Manual build without Docker (optional)

The Docker image is the supported build. For front-end development you can copy
the overlay into a clone of `HyperJet`:

```sh
git clone https://github.com/skoopplayz/HyperJet.git
cp overlay/apps/web/public/index.html overlay/apps/web/public/index.css \
   overlay/apps/web/public/hyperjet-mark.svg HyperJet/apps/web/public/
cp hyperjet-logo.png HyperJet/apps/web/public/hyperjet-logo.png
node overlay/patch-shell.mjs HyperJet/apps/web/public/index.js
cd HyperJet/apps/web
npm ci
npm run prepare:scramjet
npm start
```

That runs the web shell only. Use the Docker build or the full HyperJet
repository to run the Rust Wisp backend and Caddy.
