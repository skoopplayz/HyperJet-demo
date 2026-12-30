#!/usr/bin/env node
// Small HyperJet API process for the Northflank demo:
//   GET /api/egress   active VPN/egress profile status
//   GET /api/suggest  DuckDuckGo suggestions fetched through the active egress
//
// When SOCKS5_URL is set (an external SOCKS5 proxy or the local wireproxy
// started for WARP/Mullvad), suggestion requests use a small built-in SOCKS5
// client and send the DuckDuckGo hostname to the proxy unresolved. Otherwise
// they use Node's fetch from the same container as the proxy traffic.

import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import fs from "node:fs";

const HOST = process.env.API_HOST || "127.0.0.1";
const PORT = Number.parseInt(process.env.API_PORT || "18081", 10);
const STATUS_FILE = process.env.HYPERJET_EGRESS_FILE || "/tmp/hyperjet/egress.json";
const SOCKS5_RAW = (process.env.SOCKS5_URL || "").trim();
const MAX_SUGGESTIONS = 8;
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX = 250;
const FETCH_TIMEOUT_MS = 4500;

const cache = new Map();

function parseSocks5(raw) {
	if (!raw) return null;
	const normalized = /^[a-z0-9]+:\/\//i.test(raw) ? raw : "socks5://" + raw;
	let url;
	try {
		url = new URL(normalized);
	} catch {
		return null;
	}
	if (!["socks5:", "socks5h:"].includes(url.protocol)) return null;
	return {
		host: url.hostname,
		port: Number.parseInt(url.port || "1080", 10),
		username: decodeURIComponent(url.username || ""),
		password: decodeURIComponent(url.password || ""),
	};
}

const socks = parseSocks5(SOCKS5_RAW);

async function openSocks5Tunnel(proxy, targetHost, targetPort, timeoutMs) {
	return new Promise((resolve, reject) => {
		const socket = net.connect({ host: proxy.host, port: proxy.port });
		let buffer = Buffer.alloc(0);
		let pendingRead = null;
		let closed = false;
		let socketError = null;
		let finished = false;
		const timer = setTimeout(() => fail(new Error("SOCKS5 connection timed out")), timeoutMs);
		const onData = (chunk) => {
			buffer = Buffer.concat([buffer, chunk]);
			if (pendingRead) pendingRead();
		};
		const onError = (err) => {
			socketError = err;
			if (pendingRead) pendingRead();
			fail(err);
		};
		const onClose = () => {
			closed = true;
			if (pendingRead) pendingRead();
		};
		const detach = () => {
			socket.off("data", onData);
			socket.off("error", onError);
			socket.off("close", onClose);
		};
		const fail = (err) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			detach();
			socket.destroy();
			reject(err);
		};
		const read = async (count) => {
			while (buffer.length < count) {
				if (socketError) throw socketError;
				if (closed) throw new Error("SOCKS5 proxy closed the connection");
				await new Promise((done) => {
					pendingRead = done;
				});
				pendingRead = null;
			}
			const out = buffer.subarray(0, count);
			buffer = buffer.subarray(count);
			return out;
		};
		socket.once("error", fail);
		socket.once("connect", async () => {
			socket.off("error", fail);
			socket.on("data", onData);
			socket.on("error", onError);
			socket.on("close", onClose);
			try {
				const hasAuth = Boolean(proxy.username || proxy.password);
				socket.write(Buffer.from(hasAuth ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00]));
				const greeting = await read(2);
				if (greeting[0] !== 0x05) throw new Error("Invalid SOCKS5 greeting");
				if (greeting[1] === 0x02) {
					if (!hasAuth) throw new Error("SOCKS5 proxy requires username and password");
					const user = Buffer.from(proxy.username);
					const pass = Buffer.from(proxy.password);
					if (user.length > 255 || pass.length > 255) throw new Error("SOCKS5 credentials are too long");
					socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
					const auth = await read(2);
					if (auth[0] !== 0x01 || auth[1] !== 0x00) throw new Error("SOCKS5 authentication failed");
				} else if (greeting[1] !== 0x00) {
					throw new Error("SOCKS5 proxy rejected the offered authentication methods");
				}

				const hostBytes = Buffer.from(targetHost);
				if (hostBytes.length > 255) throw new Error("Target hostname is too long");
				const portBytes = Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff]);
				socket.write(
					Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBytes.length]), hostBytes, portBytes])
				);
				const replyHead = await read(4);
				if (replyHead[0] !== 0x05 || replyHead[1] !== 0x00) {
					throw new Error(`SOCKS5 CONNECT failed with code ${replyHead[1]}`);
				}
				let remainder = 2;
				if (replyHead[3] === 0x01) remainder = 4 + 2;
				else if (replyHead[3] === 0x04) remainder = 16 + 2;
				else if (replyHead[3] === 0x03) {
					const len = await read(1);
					remainder = len[0] + 2;
				} else throw new Error("Unknown SOCKS5 address type");
				await read(remainder);
				if (finished) return;
				finished = true;
				clearTimeout(timer);
				detach();
				resolve(socket);
			} catch (err) {
				fail(err);
			}
		});
	});
}

function readHttpResponse(socket) {
	return new Promise((resolve, reject) => {
		let buffer = Buffer.alloc(0);
		const timer = setTimeout(() => finish(new Error("HTTP response timed out")), FETCH_TIMEOUT_MS);
		const finish = (err, value) => {
			clearTimeout(timer);
			socket.off("data", onData);
			socket.off("error", onError);
			socket.off("end", onEnd);
			socket.off("close", onClose);
			if (err) reject(err);
			else resolve(value);
		};
		const parse = () => {
			const split = buffer.indexOf("\r\n\r\n");
			if (split < 0) return;
			const head = buffer.subarray(0, split).toString("utf8");
			const body = buffer.subarray(split + 4);
			const lines = head.split("\r\n");
			const status = Number(lines[0].split(" ")[1] || 0);
			const headers = {};
			for (const line of lines.slice(1)) {
				const idx = line.indexOf(":");
				if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
			}
			if (/chunked/i.test(headers["transfer-encoding"] || "")) {
				const decoded = decodeChunked(body);
				if (decoded !== null) finish(null, { status, headers, body: decoded });
				return;
			}
			const length = Number.parseInt(headers["content-length"] || "", 10);
			if (Number.isFinite(length)) {
				if (body.length >= length) finish(null, { status, headers, body: body.subarray(0, length) });
				return;
			}
			// No length and no chunked encoding: wait for the server to close.
			finish(null, { status, headers, body });
		};
		const decodeChunked = (data) => {
			const chunks = [];
			let offset = 0;
			while (true) {
				const lineEnd = data.indexOf("\r\n", offset);
				if (lineEnd < 0) return null;
				const size = Number.parseInt(data.subarray(offset, lineEnd).toString("ascii").trim(), 16);
				if (!Number.isFinite(size)) return null;
				offset = lineEnd + 2;
				if (size === 0) return Buffer.concat(chunks);
				if (data.length < offset + size + 2) return null;
				chunks.push(data.subarray(offset, offset + size));
				offset += size + 2;
			}
		};
		const onData = (chunk) => {
			buffer = Buffer.concat([buffer, chunk]);
			parse();
			if (buffer.length > 1024 * 1024) finish(new Error("Suggestion response is too large"));
		};
		const onError = (err) => finish(err);
		const onEnd = () => {
			parse();
			const split = buffer.indexOf("\r\n\r\n");
			if (split >= 0) {
				const headersPart = buffer.subarray(0, split).toString("utf8");
				const lines = headersPart.split("\r\n");
				const status = Number(lines[0].split(" ")[1] || 0);
				const headers = {};
				for (const line of lines.slice(1)) {
					const idx = line.indexOf(":");
					if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
				}
				finish(null, { status, headers, body: buffer.subarray(split + 4) });
			} else finish(new Error("Incomplete HTTP response"));
		};
		const onClose = () => finish(new Error("Connection closed before the response completed"));
		socket.on("data", onData);
		socket.on("error", onError);
		socket.on("end", onEnd);
		socket.on("close", onClose);
	});
}

async function fetchThroughSocks5(url, timeoutMs) {
	const tunnel = await openSocks5Tunnel(socks, url.hostname, Number(url.port || 443), timeoutMs);
	return new Promise((resolve, reject) => {
		const secure = tls.connect({
			socket: tunnel,
			servername: url.hostname,
			rejectUnauthorized: true,
		});
		let settled = false;
		const timer = setTimeout(() => fail(new Error("Tunneled HTTPS request timed out")), timeoutMs);
		const fail = (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			secure.destroy();
			tunnel.destroy();
			reject(err);
		};
		secure.once("error", fail);
		secure.once("secureConnect", async () => {
			try {
				const pathAndQuery = url.pathname + url.search;
				const request = [
					`GET ${pathAndQuery} HTTP/1.1`,
					`Host: ${url.host}`,
					"User-Agent: HyperJet-Demo/1.0 (DuckDuckGo suggestions)",
					"Accept: application/json, text/javascript;q=0.9",
					"Accept-Encoding: identity",
					"Accept-Language: en-US,en;q=0.8",
					"Referer: https://duckduckgo.com/",
					"Connection: close",
					"",
					"",
				].join("\r\n");
				secure.write(request);
				const response = await readHttpResponse(secure);
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				tunnel.destroy();
				secure.destroy();
				if (response.status < 200 || response.status >= 300) {
					reject(new Error(`DuckDuckGo returned HTTP ${response.status}`));
					return;
				}
				resolve(response.body.toString("utf8"));
			} catch (err) {
				fail(err);
			}
		});
	});
}

async function fetchDirect(url, timeoutMs) {
	const response = await fetch(url, {
		headers: {
			"User-Agent": "HyperJet-Demo/1.0 (DuckDuckGo suggestions)",
			Accept: "application/json, text/javascript;q=0.9",
			"Accept-Language": "en-US,en;q=0.8",
			Referer: "https://duckduckgo.com/",
		},
		redirect: "follow",
		signal: AbortSignal.timeout(timeoutMs),
	});
	if (!response.ok) throw new Error(`DuckDuckGo returned HTTP ${response.status}`);
	return response.text();
}

function parseSuggestions(raw, query) {
	let data;
	try {
		data = JSON.parse(raw);
	} catch {
		return [];
	}
	let list = [];
	if (Array.isArray(data) && Array.isArray(data[1])) list = data[1];
	else if (Array.isArray(data)) list = data.map((item) => (typeof item === "string" ? item : item?.phrase));
	return list
		.filter((item) => typeof item === "string")
		.map((item) => item.trim())
		.filter((item) => item && item.length <= 160)
		.filter((item, index, arr) => arr.findIndex((x) => x.toLowerCase() === item.toLowerCase()) === index)
		.slice(0, MAX_SUGGESTIONS);
}

async function getSuggestions(query) {
	const key = query.trim().toLowerCase();
	const cached = cache.get(key);
	if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.suggestions;

	const url = new URL("https://duckduckgo.com/ac/");
	url.searchParams.set("q", query);
	url.searchParams.set("type", "list");
	const body = socks ? await fetchThroughSocks5(url, FETCH_TIMEOUT_MS) : await fetchDirect(url, FETCH_TIMEOUT_MS);
	const suggestions = parseSuggestions(body, query);
	if (cache.size >= CACHE_MAX) {
		const oldestKey = cache.keys().next().value;
		cache.delete(oldestKey);
	}
	cache.set(key, { at: Date.now(), suggestions });
	return suggestions;
}

function sendJson(res, status, payload, extraHeaders = {}) {
	const body = JSON.stringify(payload);
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": Buffer.byteLength(body),
		"Cache-Control": "no-store",
		"X-Content-Type-Options": "nosniff",
		...extraHeaders,
	});
	res.end(body);
}

function readEgressStatus() {
	try {
		return JSON.parse(fs.readFileSync(STATUS_FILE, "utf8"));
	} catch {
		return {
			profile: socks ? "socks5" : "direct",
			label: socks ? "SOCKS5 proxy" : "Direct egress",
			transport: socks ? "socks5" : "direct",
			ready: true,
			detail: "",
		};
	}
}

const server = http.createServer(async (req, res) => {
	try {
		const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
		if (req.method !== "GET" && req.method !== "HEAD") {
			return sendJson(res, 405, { error: "method not allowed" });
		}
		if (url.pathname === "/api/egress") {
			return sendJson(res, 200, readEgressStatus(), { "Cache-Control": "no-store" });
		}
		if (url.pathname === "/api/suggest") {
			const raw = (url.searchParams.get("q") || "").trim();
			if (!raw || raw.length > 160) return sendJson(res, 400, { error: "invalid query", suggestions: [] });
			try {
				const suggestions = await getSuggestions(raw);
				return sendJson(
					res,
					200,
					{ query: raw, suggestions, source: "duckduckgo", egress: socks ? "socks5" : "direct" },
					{ "Cache-Control": "public, max-age=300" }
				);
			} catch (err) {
				console.warn("[hyperjet-api] suggestions failed:", err?.message || err);
				return sendJson(res, 502, { error: "suggestions unavailable", suggestions: [] });
			}
		}
		return sendJson(res, 404, { error: "not found" });
	} catch (err) {
		console.error("[hyperjet-api] request error:", err?.message || err);
		if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
		else res.destroy();
	}
});

server.listen(PORT, HOST, () => {
	console.log(
		`[hyperjet-api] listening on http://${HOST}:${PORT} (suggestions via ${socks ? `SOCKS5 ${socks.host}:${socks.port}` : "direct egress"})`
	);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
	process.on(signal, () => server.close(() => process.exit(0)));
}
