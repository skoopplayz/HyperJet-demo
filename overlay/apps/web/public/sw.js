"use strict";

// HyperJet service worker.
//
// Pipeline:
//   - Requests outside the Scramjet prefix go straight to the network.
//   - Binary media (image/font/audio/video/track) streams raw bytes from the
//     encrypted Wisp transport, with no HTML/JS rewriting and no buffering.
//   - Video, audio, and track requests are never stored in the edge cache.
//   - Same-origin JavaScript is fetched through BareClient, rewritten by a
//     pool of dedicated Wasm workers hosted by the HyperJet shell page, then
//     stored in Cache API + IndexedDB if it is a fingerprinted, immutable
//     build artifact.
//   - Everything else (documents, CSS, workers, POST, etc.) uses stock
//     Scramjet with full header/HTML/CSS/JS rewriting.

importScripts(
	"/config.js",
	"/hyperjet/cache.js",
	"/scram/scramjet.all.js"
);

const HJ = self.HYPERJET_CONFIG;
const { ScramjetServiceWorker } = $scramjetLoadWorker();
const scramjet = new ScramjetServiceWorker();

// Internal module 37 of the patched Scramjet 1.1.0 bundle. Exposes setConfig
// (Nk), loadCodecs (Ec), codec decode (P_), and related helpers.
const scramjetCore = typeof self.$hyperjetRequire === "function" ? self.$hyperjetRequire(37) : null;

const edge = HJ.features.edgeCache ? new HyperJetEdgeCache(HJ.cache) : null;

// Active fallback tier reported by the shell. Tier 2 uses the stock Scramjet
// rewrite path only (no worker rewrite, no binary fast path, no edge cache).
let runtimeTier = 1;

// Developer tools telemetry: network and rewrite events go to the shell over a
// BroadcastChannel. The drawer listens; nothing else is affected.
const devChannel = typeof BroadcastChannel === "function" ? new BroadcastChannel("hyperjet-devtools") : null;

function devEmit(payload) {
	if (!devChannel) return;
	try {
		devChannel.postMessage(payload);
	} catch {}
}

const BINARY_DESTINATIONS = new Set(["image", "font", "audio", "video", "track"]);
// Audio and video are streamed straight through and never stored in the edge cache,
// so playback starts fast and large segments do not fill the phone storage.
const STREAM_DESTINATIONS = new Set(["audio", "video", "track"]);
// Transient upstream statuses that are retried for plain GET requests.
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);

// Headers from the target that must never reach the browser. Same intent as
// Scramjet's SEC_HEADERS plus hop-by-hop and origin-policy headers that would
// apply to the HyperJet origin instead of the target.
const SKIP_RESPONSE_HEADERS = new Set([
	"cross-origin-embedder-policy",
	"cross-origin-opener-policy",
	"cross-origin-resource-policy",
	"content-security-policy",
	"content-security-policy-report-only",
	"expect-ct",
	"feature-policy",
	"origin-isolation",
	"strict-transport-security",
	"upgrade-insecure-requests",
	"x-content-type-options",
	"x-download-options",
	"x-frame-options",
	"x-permitted-cross-domain-policies",
	"x-powered-by",
	"x-xss-protection",
	"clear-site-data",
	"permissions-policy",
	"alt-svc",
	"public-key-pins",
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	"set-cookie",
]);

// Headers from the browser request that must not be forwarded as-is. Referer,
// Origin, Cookie, and Sec-Fetch-* are rebuilt from the target and emulated
// state below.
const SKIP_REQUEST_HEADERS = new Set([
	"host",
	"connection",
	"content-length",
	"cookie",
	"referer",
	"origin",
	"accept-encoding",
	"sec-fetch-site",
	"sec-fetch-mode",
	"sec-fetch-dest",
	"sec-fetch-user",
	"upgrade-insecure-requests",
	"service-worker",
	"x-hyperjet-prefetch",
]);

self.addEventListener("install", () => {
	self.skipWaiting();
});

self.addEventListener("activate", (event) => {
	event.waitUntil(
		(async () => {
			const keep = new Set([HJ.cache.name]);
			for (const name of await caches.keys()) {
				if (name.startsWith("hyperjet-edge-") && !keep.has(name)) {
					await caches.delete(name).catch(() => {});
				}
			}
			await self.clients.claim();
		})()
	);
});

self.addEventListener("fetch", (event) => {
	event.respondWith(handleRequest(event));
});

self.addEventListener("message", (event) => {
	const data = event.data;
	if (!data || typeof data !== "object" || typeof data.type !== "string") return;
	if (data.type === "hyperjet:tier") {
		runtimeTier = data.tier === 2 || data.tier === 3 ? data.tier : 1;
		return;
	}
	if (!data.type.startsWith("hyperjet:")) return;
	if (data.type === "hyperjet:claim") {
		event.waitUntil(self.clients.claim().catch(() => {}));
		return;
	}
	if (!edge) return;
	if (data.type === "hyperjet:cache-stats") {
		event.waitUntil(
			edge
				.stats()
				.then((stats) => event.source?.postMessage({ type: "hyperjet:cache-stats", id: data.id, stats }))
				.catch((err) => event.source?.postMessage({ type: "hyperjet:cache-stats", id: data.id, error: String(err) }))
		);
	} else if (data.type === "hyperjet:cache-clear") {
		event.waitUntil(
			edge
				.clear()
				.then(() => event.source?.postMessage({ type: "hyperjet:cache-clear", id: data.id, ok: true }))
				.catch((err) => event.source?.postMessage({ type: "hyperjet:cache-clear", id: data.id, error: String(err) }))
		);
	}
});

function isTlsNameError(err) {
	const text = String((err && (err.stack || err.message)) || err || "");
	return text.includes("UnrecognisedName") || text.includes("unrecognized name");
}

function alternateHttpPageRequest(event, ctx) {
	const target = new URL(ctx.target.href);
	if (target.protocol !== "https:") return null;
	target.protocol = "http:";
	const request = event.request;
	const encoded = scramjet.encodeUrl(target);
	try {
		return new Request(encoded, {
			method: request.method,
			headers: new Headers(request.headers),
			credentials: request.credentials,
			mode: "same-origin",
			redirect: request.redirect,
			referrer: request.referrer,
		});
	} catch {
		return null;
	}
}

// Tell the shell that a proxied request failed so it can show the branded
// HyperJet error page and start the tier fallback countdown.
async function notifyFetchError(url, err) {
	try {
		const reason = String((err && (err.message || err)) || "request failed");
		const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
		for (const client of clients) {
			try {
				client.postMessage({ type: "hyperjet:fetch-error", url, reason, tier: runtimeTier });
			} catch {}
		}
	} catch {}
}

function emitNetwork(request, ctx, response, started, failure) {
	if (!devChannel) return;
	const headers = response ? response.headers : null;
	const path = headers?.get("X-HyperJet-Path") || (failure ? "error" : "scramjet");
	const cache = headers?.get("X-HyperJet-Cache") || (runtimeTier === 2 ? "disabled" : "");
	devEmit({
		type: "network",
		ts: Date.now(),
		method: request.method,
		url: request.url,
		target: ctx ? ctx.targetUrl : request.url,
		destination: (ctx && ctx.destination) || request.destination || "",
		tier: runtimeTier,
		status: response ? response.status : 0,
		path: path.toLowerCase(),
		cache: cache.toLowerCase(),
		ms: Math.round(performance.now() - started),
		error: failure ? String(failure.message || failure) : "",
	});
}

async function handleRequest(event) {
	const request = event.request;
	const started = performance.now();
	let ctx = null;
	try {
		await scramjet.loadConfig();
		if (!scramjet.config) return fetch(request);
		const wasmUrl = location.origin + scramjet.config.files.wasm;
		// Keep the raw Wasm file available for preload and for the rewriter
		// workers. Plain script requests still get Scramjet's JS wrapper.
		if (request.url === wasmUrl && request.destination !== "script") return fetch(request);
		if (!scramjet.route(event)) return fetch(request);

		ctx = parseProxyRequest(request);
		if (!ctx) return scramjet.fetch(event);

		const produce = async () => {
			let lastError = null;
			for (let attempt = 0; attempt < 3; attempt++) {
				try {
					const response = await produceResponse(event, ctx);
					// Sites and upstream transports sometimes answer once with a
					// transient 429 or 5xx. Retry briefly before giving the browser
					// an error page.
					if (attempt < 2 && request.method === "GET" && RETRY_STATUSES.has(response.status)) {
						try {
							await response.body?.cancel();
						} catch {}
						await new Promise((done) => setTimeout(done, attempt === 0 ? 350 : 900));
						continue;
					}
					return response;
				} catch (err) {
					lastError = err;
					if (request.method !== "GET" || attempt === 2) throw err;
					await new Promise((done) => setTimeout(done, attempt === 0 ? 250 : 700));
				}
			}
			throw lastError || new Error("HyperJet request failed");
		};
		const plan = planRequest(request, ctx);
		try {
			const response = edge && plan ? await edge.fetchAndCache(event, plan, produce) : await produce();
			if (
				ctx.destination === "document" &&
				response.status >= 500 &&
				(await response.clone().text().then(isTlsNameError).catch(() => false))
			) {
				const fallback = alternateHttpPageRequest(event, ctx);
				if (fallback) {
					console.warn("[hyperjet] HTTPS hostname rejected, retrying over HTTP:", ctx.targetUrl);
					return await fetch(fallback);
				}
			}
			emitNetwork(request, ctx, response, started, null);
			return response;
		} catch (err) {
			if (ctx.destination !== "document" || !isTlsNameError(err)) throw err;
			const fallback = alternateHttpPageRequest(event, ctx);
			if (!fallback) throw err;
			console.warn("[hyperjet] HTTPS hostname rejected, retrying over HTTP:", ctx.targetUrl);
			return await fetch(fallback);
		}
	} catch (err) {
		emitNetwork(request, ctx, null, started, err);
		console.warn("[hyperjet] request failed:", request.url, err?.message || err);
		const prefix = scramjet.config?.prefix || HJ.proxy.prefix;
		if (request.url.startsWith(location.origin + prefix)) {
			notifyFetchError(request.url, err);
			return Response.error();
		}
		// Never let an engine error break the static shell or compatibility UI.
		try {
			return await fetch(request);
		} catch {
			return Response.error();
		}
	}
}

function decodeCodec(value) {
	if (!value) return "";
	if (scramjetCore && typeof scramjetCore.P_ === "function") {
		try {
			const decoded = scramjetCore.P_(value);
			if (typeof decoded === "string") return decoded;
		} catch {}
	}
	try {
		return decodeURIComponent(value);
	} catch {
		return "";
	}
}

/** Decode a proxied URL whose control query parameters were already removed. */
function decodeProxiedUrl(url, prefix) {
	const prefixed = location.origin + prefix;
	let hash = "";
	if (url.hash.length > 1) {
		const decodedHash = decodeCodec(url.hash.slice(1));
		if (decodedHash) hash = "#" + decodedHash;
	}
	const bare = new URL(url.href);
	bare.hash = "";
	if (!bare.href.startsWith(prefixed)) return null;
	const target = decodeCodec(bare.href.slice(prefixed.length));
	if (!target) return null;
	return target + hash;
}

function unrewriteToUrl(raw) {
	try {
		const url = new URL(raw);
		const prefix = scramjet.config.prefix;
		if (!raw.startsWith(location.origin + prefix)) return null;
		const decoded = decodeProxiedUrl(url, prefix);
		if (!decoded) return null;
		const target = new URL(decoded);
		return target.protocol === "http:" || target.protocol === "https:" ? target : null;
	} catch {
		return null;
	}
}

function parseProxyRequest(request) {
	const config = scramjet.config;
	const prefix = config.prefix;
	const origin = location.origin;
	if (!request.url.startsWith(origin + prefix)) return null;

	let url;
	try {
		url = new URL(request.url);
	} catch {
		return null;
	}
	if (url.origin !== origin || !url.pathname.startsWith(prefix)) return null;

	let scriptType = "";
	const extraParams = [];
	for (const [param, value] of [...url.searchParams.entries()]) {
		switch (param) {
			case "type":
				scriptType = value;
				break;
			case "dest":
				break;
			case "topFrame":
			case "parentFrame":
				break;
			default:
				extraParams.push([param, value]);
				break;
		}
		url.searchParams.delete(param);
	}

	const decoded = decodeProxiedUrl(url, prefix);
	if (!decoded) return null;
	let target;
	try {
		target = new URL(decoded);
	} catch {
		return null;
	}
	if (target.protocol !== "http:" && target.protocol !== "https:") return null;
	for (const [param, value] of extraParams) target.searchParams.set(param, value);
	// Never let the proxy escape back to its own origin.
	if (target.origin === origin) return null;

	return {
		target,
		targetUrl: target.href,
		scriptType,
		module: scriptType === "module",
		destination: request.destination || "",
	};
}

function planRequest(request, ctx) {
	if (!edge || runtimeTier === 2 || request.method !== "GET") return null;
	if (request.headers.has("range")) return null;
	if (request.cache === "no-store") return null;
	const bypassLookup = request.cache === "reload" || request.cache === "no-cache";

	if (STREAM_DESTINATIONS.has(ctx.destination)) return null;

	if (BINARY_DESTINATIONS.has(ctx.destination)) {
		return {
			key: request.url,
			kind: "binary",
			fingerprinted: HyperJetEdgeCache.looksFingerprinted(ctx.targetUrl),
			targetUrl: ctx.targetUrl,
			bypassLookup,
		};
	}

	if (ctx.destination === "script" && HJ.features.workerRewrites) {
		const fingerprinted = HyperJetEdgeCache.looksFingerprinted(ctx.targetUrl);
		if (!fingerprinted) return null;
		return {
			key: request.url,
			kind: "script",
			fingerprinted: true,
			targetUrl: ctx.targetUrl,
			bypassLookup,
		};
	}

	return null;
}

async function produceResponse(event, ctx) {
	const request = event.request;

	if (runtimeTier !== 2 && HJ.features.workerRewrites && ctx.destination === "script" && request.method === "GET") {
		try {
			return await fetchScriptWithWorker(event, ctx);
		} catch (err) {
			console.warn("[hyperjet] worker rewrite failed, using stock rewriter:", err?.message || err);
			return scramjet.fetch(event);
		}
	}

	if (runtimeTier !== 2 && HJ.features.binaryFastPath && BINARY_DESTINATIONS.has(ctx.destination) && request.method === "GET") {
		try {
			return await fetchBinaryFast(event, ctx);
		} catch (err) {
			console.warn("[hyperjet] binary fast path failed, using stock fetch:", err?.message || err);
			return scramjet.fetch(event);
		}
	}

	return scramjet.fetch(event);
}

async function getClient(event) {
	if (!event.clientId) return null;
	try {
		return await self.clients.get(event.clientId);
	} catch {
		return null;
	}
}

function parseRawUrl(value, fallback) {
	try {
		const url = new URL(value);
		if (url.protocol === "http:" || url.protocol === "https:") return url;
	} catch {}
	return fallback;
}

function getAllRawHeader(rawHeaders, name) {
	if (!rawHeaders) return null;
	const direct = rawHeaders[name];
	if (direct !== undefined) return direct;
	for (const key of Object.keys(rawHeaders)) {
		if (key.toLowerCase() === name) return rawHeaders[key];
	}
	return null;
}

function toRawHeadersObject(rawHeaders) {
	const out = {};
	if (!rawHeaders) return out;
	for (const key of Object.keys(rawHeaders)) {
		out[key.toLowerCase()] = rawHeaders[key];
	}
	return out;
}

function buildUpstreamHeaders(request, ctx) {
	const headers = {};
	for (const [key, value] of request.headers) {
		const lower = key.toLowerCase();
		if (SKIP_REQUEST_HEADERS.has(lower)) continue;
		headers[lower] = value;
	}

	const clientTarget = request.referrer ? unrewriteToUrl(request.referrer) : null;
	if (clientTarget) {
		headers["referer"] =
			clientTarget.origin === ctx.target.origin ? clientTarget.href : clientTarget.origin + "/";
		if (request.headers.has("origin")) headers["origin"] = clientTarget.origin;
	}

	const cookies = scramjet.cookieStore.getCookies(ctx.target, false);
	if (cookies) headers["cookie"] = cookies;

	headers["sec-fetch-dest"] = request.destination || "empty";
	headers["sec-fetch-mode"] = request.mode || "no-cors";
	if (clientTarget) {
		headers["sec-fetch-site"] = clientTarget.origin === ctx.target.origin ? "same-origin" : "cross-site";
	} else {
		headers["sec-fetch-site"] = request.mode === "navigate" ? "none" : "same-origin";
	}
	const fetchUser = request.headers.get("sec-fetch-user");
	if (fetchUser) headers["sec-fetch-user"] = fetchUser;
	if (request.headers.has("upgrade-insecure-requests") || (request.mode === "navigate" && ctx.target.protocol === "https:")) {
		headers["upgrade-insecure-requests"] = "1";
	}

	// EpoxyTransport expects an iterable header list (Headers), not a plain object.
	return new Headers(headers);
}

function buildResponseHeaders(rawHeaders, { rewritten }) {
	const source = toRawHeadersObject(rawHeaders);
	const headers = new Headers();

	for (const [key, value] of Object.entries(source)) {
		if (SKIP_RESPONSE_HEADERS.has(key)) continue;
		if (rewritten && (key === "content-encoding" || key === "content-length" || key === "content-md5")) continue;
		if (value === undefined || value === null) continue;
		if (Array.isArray(value)) {
			for (const item of value) headers.append(key, String(item));
		} else {
			headers.set(key, String(value));
		}
	}

	headers.delete("set-cookie");
	return headers;
}

function noBodyStatus(status) {
	return status === 101 || status === 204 || status === 205 || status === 304;
}

function persistCookieJarLater() {
	try {
		const open = indexedDB.open("$scramjet", 1);
		open.onupgradeneeded = () => {
			const db = open.result;
			// Match Scramjet's own `$scramjet` v1 schema so creating the DB here
			// can never leave the controller missing a store.
			for (const store of ["config", "cookies", "redirectTrackers", "referrerPolicies", "publicSuffixList"]) {
				if (!db.objectStoreNames.contains(store)) db.createObjectStore(store);
			}
		};
		open.onerror = () => {};
		open.onsuccess = () => {
			const db = open.result;
			try {
				const tx = db.transaction("cookies", "readwrite");
				tx.objectStore("cookies").put(JSON.parse(scramjet.cookieStore.dump()), "cookies");
				tx.oncomplete = () => db.close();
				tx.onerror = () => db.close();
			} catch {
				db.close();
			}
		};
	} catch {}
}

async function absorbResponseCookies(event, finalUrl, rawHeaders, client) {
	const setCookie = getAllRawHeader(rawHeaders, "set-cookie");
	if (!setCookie) return;
	const list = Array.isArray(setCookie) ? setCookie : [setCookie];
	try {
		scramjet.cookieStore.setCookies(list, finalUrl);
	} catch (err) {
		console.debug("[hyperjet] cookie parse failed:", err?.message || err);
	}
	persistCookieJarLater();

	if (!client) return;
	for (const cookie of list) {
		try {
			// Scramjet's client module updates document.cookie and acknowledges.
			// Never let a missing client acknowledgement block the response.
			await Promise.race([
				scramjet.dispatch(client, { scramjet$type: "cookie", cookie, url: finalUrl.href }),
				new Promise((resolve) => setTimeout(resolve, 250)),
			]);
		} catch {}
	}
}

async function fetchBinaryFast(event, ctx) {
	const request = event.request;
	const client = await getClient(event);
	const headers = buildUpstreamHeaders(request, ctx);

	const response = await scramjet.client.fetch(ctx.target.href, {
		method: request.method,
		headers,
		credentials: "omit",
		mode: request.mode === "cors" ? "cors" : "same-origin",
		cache: "default",
		redirect: "follow",
	});
	const finalUrl = parseRawUrl(response.finalURL, ctx.target);
	await absorbResponseCookies(event, finalUrl, response.rawHeaders, client);

	const outHeaders = buildResponseHeaders(response.rawHeaders, { rewritten: false });
	outHeaders.set("X-HyperJet-Path", "binary-fast");

	return new Response(noBodyStatus(response.status) || request.method === "HEAD" ? null : response.body, {
		status: response.status,
		statusText: response.statusText || "",
		headers: outHeaders,
	});
}

async function rewriteInPage(payload) {
	const listed = await self.clients.matchAll({ type: "window", includeUncontrolled: false });
	// Only the HyperJet shell page hosts the worker pool. Proxied pages and
	// other tabs are ignored so they never add a timeout before the fallback.
	const clients = (listed || []).filter((client) => {
		try {
			const path = new URL(client.url).pathname;
			return path === "/" || path === "/index.html";
		} catch {
			return false;
		}
	});
	if (!clients.length) throw new Error("No HyperJet shell page is available for the rewriter pool");

	let lastError = null;
	for (const client of clients) {
		try {
			return await new Promise((resolve, reject) => {
				const channel = new MessageChannel();
				const timer = setTimeout(() => reject(new Error("Page rewriter pool timed out")), 15000);
				channel.port1.onmessage = (event) => {
					clearTimeout(timer);
					const data = event.data;
					if (!data || data.type !== "hyperjet:rewrite-result") {
						reject(new Error("Invalid reply from page rewriter pool"));
					} else if (data.ok) {
						resolve(data.result);
					} else {
						reject(new Error(data.error || "Page rewriter pool failed"));
					}
				};
				try {
					client.postMessage({ type: "hyperjet:rewrite", payload }, [channel.port2]);
				} catch (err) {
					clearTimeout(timer);
					reject(err);
				}
			});
		} catch (err) {
			lastError = err;
		}
	}
	throw lastError || new Error("Page rewriter pool did not respond");
}

async function fetchScriptWithWorker(event, ctx) {
	const request = event.request;
	const client = await getClient(event);
	const headers = buildUpstreamHeaders(request, ctx);

	const response = await scramjet.client.fetch(ctx.target.href, {
		method: request.method,
		headers,
		credentials: "omit",
		mode: request.mode === "cors" ? "cors" : "same-origin",
		cache: "default",
		redirect: "follow",
	});
	const finalUrl = parseRawUrl(response.finalURL, ctx.target);
	await absorbResponseCookies(event, finalUrl, response.rawHeaders, client);

	if (response.status !== 200 || !response.body) {
		const passthroughHeaders = buildResponseHeaders(response.rawHeaders, { rewritten: false });
		passthroughHeaders.set("X-HyperJet-Path", "script-passthrough");
		return new Response(noBodyStatus(response.status) ? null : response.body, {
			status: response.status,
			statusText: response.statusText || "",
			headers: passthroughHeaders,
		});
	}

	const bytes = await response.body.arrayBuffer();
	const rewriteStarted = performance.now();
	const rewritten = await rewriteInPage({
		bytes,
		url: finalUrl.href,
		meta: { origin: finalUrl.href, base: finalUrl.href },
		module: ctx.module,
		config: scramjet.config,
	});
	if (typeof rewritten !== "string" && !(rewritten instanceof ArrayBuffer)) {
		throw new Error("rewriter returned an unexpected type");
	}
	if (devChannel) {
		const decoder = new TextDecoder();
		const preview = (text) => text.slice(0, 7000);
		devEmit({
			type: "rewrite",
			ts: Date.now(),
			url: finalUrl.href,
			host: finalUrl.host,
			ms: Math.round(performance.now() - rewriteStarted),
			bytes: bytes.byteLength,
			raw: preview(decoder.decode(bytes.slice(0, 7000))),
			rewritten: preview(typeof rewritten === "string" ? rewritten : decoder.decode(new Uint8Array(rewritten).slice(0, 7000))),
		});
	}

	const outHeaders = buildResponseHeaders(response.rawHeaders, { rewritten: true });
	if (!outHeaders.has("content-type")) outHeaders.set("content-type", "application/javascript; charset=utf-8");
	outHeaders.set("X-HyperJet-Path", "worker-rewrite");

	return new Response(rewritten, {
		status: 200,
		statusText: response.statusText || "OK",
		headers: outHeaders,
	});
}
