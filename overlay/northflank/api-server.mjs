#!/usr/bin/env node
// Small HyperJet API process for the Northflank demo:
//   GET /api/egress   active VPN/egress profile status
//   GET /api/suggest  DuckDuckGo suggestions fetched through the active egress
//   GET/POST/DELETE /api/vpn  status and live WireGuard config from Settings
//
// When SOCKS5_URL is set (an external SOCKS5 proxy or the local wireproxy
// started for WARP/Mullvad), suggestion requests use a small built-in SOCKS5
// client and send the DuckDuckGo hostname to the proxy unresolved. Otherwise
// they use Node's fetch from the same container as the proxy traffic.
// The API process also starts and restarts epoxy-server so a VPN added in
// Settings can switch the Wisp egress without restarting the container.

import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const HOST = process.env.API_HOST || "127.0.0.1";
const PORT = Number.parseInt(process.env.API_PORT || "18081", 10);
const RUNTIME_DIR = process.env.HYPERJET_RUNTIME_DIR || "/tmp/hyperjet";
const STATUS_FILE = process.env.HYPERJET_EGRESS_FILE || path.join(RUNTIME_DIR, "egress.json");
const SOCKS5_RAW = (process.env.SOCKS5_URL || "").trim();
const MAX_SUGGESTIONS = 8;
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX = 250;
const FETCH_TIMEOUT_MS = 4500;

const STATE_DIR = process.env.VPN_STATE_DIR || path.join(RUNTIME_DIR, "vpn");
const VPN_PORT = Number.parseInt(process.env.VPN_SOCKS_PORT || "25344", 10);
const WIREPROXY_BIN = process.env.WIREPROXY_BIN || "wireproxy";
const EPOXY_BIN = process.env.EPOXY_BIN || "epoxy-server";
const EPOXY_CONFIG = process.env.EPOXY_CONFIG || "/etc/hyperjet/epoxy.toml";
const EPOXY_PORT = Number.parseInt(process.env.EPOXY_PORT || "4000", 10);
const WIREPROXY_PID_FILE = path.join(RUNTIME_DIR, "wireproxy.pid");
const WIREPROXY_ENV_CONFIG = path.join(STATE_DIR, "wireproxy.conf");
const WIREPROXY_CUSTOM_CONFIG = path.join(STATE_DIR, "user-wireproxy.conf");
const CUSTOM_VPN_MARKER = path.join(STATE_DIR, "user-vpn.json");
const MAX_VPN_CONFIG_BYTES = 20000;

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

const baseSocks = parseSocks5(SOCKS5_RAW);
let activeSocks = baseSocks;
let vpnState = { active: false, name: "", label: "" };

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

async function fetchThroughSocks5(proxy, url, timeoutMs) {
	const tunnel = await openSocks5Tunnel(proxy, url.hostname, Number(url.port || 443), timeoutMs);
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
	const proxy = activeSocks;
	const body = proxy
		? await fetchThroughSocks5(proxy, url, FETCH_TIMEOUT_MS)
		: await fetchDirect(url, FETCH_TIMEOUT_MS);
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

function readStatusFile() {
	try {
		return JSON.parse(fs.readFileSync(STATUS_FILE, "utf8"));
	} catch {
		return null;
	}
}

function fallbackBaseStatus() {
	return {
		profile: baseSocks ? "socks5" : "direct",
		label: baseSocks ? "SOCKS5 proxy" : "Direct egress",
		transport: baseSocks ? "socks5" : "direct",
		ready: true,
		socks5: baseSocks ? `${baseSocks.host}:${baseSocks.port}` : null,
		endpoint: null,
		detail: baseSocks
			? "Traffic exits through the configured SOCKS5 proxy."
			: "Traffic uses the container network directly.",
	};
}

const baseStatus = readStatusFile() || fallbackBaseStatus();
try {
	const marker = JSON.parse(fs.readFileSync(CUSTOM_VPN_MARKER, "utf8"));
	if (marker && marker.active) {
		vpnState = { active: true, name: marker.name || "", label: marker.label || "Custom VPN" };
		activeSocks = parseSocks5(`socks5://127.0.0.1:${VPN_PORT}`);
	}
} catch {}

function readEgressStatus() {
	const stored = readStatusFile();
	const base = stored || baseStatus;
	return {
		...base,
		custom: Boolean(vpnState.active),
		configurable: true,
	};
}

function writeEgressStatus(status) {
	fs.mkdirSync(RUNTIME_DIR, { recursive: true });
	fs.writeFileSync(STATUS_FILE, JSON.stringify(status, null, 2) + "\n", { mode: 0o644 });
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPortOpen(port, host = "127.0.0.1", timeoutMs = 400) {
	return new Promise((resolve) => {
		const socket = net.connect({ host, port });
		let settled = false;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			socket.destroy();
			resolve(value);
		};
		socket.once("connect", () => finish(true));
		socket.once("error", () => finish(false));
		setTimeout(() => finish(false), timeoutMs);
	});
}

async function waitForPort(port, timeoutMs, label) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await isPortOpen(port)) return true;
		await sleep(150);
	}
	throw new Error(`${label} did not open port ${port} within ${Math.round(timeoutMs / 1000)}s`);
}

async function waitForPortClosed(port, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!(await isPortOpen(port))) return true;
		await sleep(120);
	}
	return false;
}

function isPidAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 1) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function readWireproxyPid() {
	try {
		const raw = fs.readFileSync(WIREPROXY_PID_FILE, "utf8").trim();
		const pid = Number.parseInt(raw, 10);
		return Number.isInteger(pid) ? pid : null;
	} catch {
		return null;
	}
}

async function stopWireproxy() {
	const pid = readWireproxyPid();
	if (pid && isPidAlive(pid)) {
		try {
			process.kill(pid, "SIGTERM");
		} catch {}
		const deadline = Date.now() + 2000;
		while (Date.now() < deadline && isPidAlive(pid)) await sleep(100);
		if (isPidAlive(pid)) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
	}
	try {
		fs.rmSync(WIREPROXY_PID_FILE, { force: true });
	} catch {}
}

async function startWireproxy(configPath) {
	await stopWireproxy();
	await waitForPortClosed(VPN_PORT, 3000);
	const logPath = path.join(RUNTIME_DIR, "wireproxy.log");
	const logFd = fs.openSync(logPath, "a");
	const child = spawn(WIREPROXY_BIN, ["-c", configPath, "-s"], {
		detached: true,
		stdio: ["ignore", logFd, logFd],
	});
	let exitCode = null;
	child.once("exit", (code) => {
		exitCode = code === null ? -1 : code;
	});
	child.once("error", (err) => {
		exitCode = -1;
		console.error("[hyperjet-api] wireproxy spawn failed:", err.message);
	});
	child.unref();
	if (child.pid) fs.writeFileSync(WIREPROXY_PID_FILE, String(child.pid), { mode: 0o600 });
	const readLogTail = () => {
		try {
			return fs.readFileSync(logPath, "utf8").trim().slice(-600);
		} catch {
			return "";
		}
	};
	try {
		await waitForPort(VPN_PORT, 12000, "wireproxy");
	} catch (err) {
		if (exitCode !== null || !isPidAlive(child.pid)) {
			await stopWireproxy();
			throw new Error(`wireproxy exited (code ${exitCode}). ${readLogTail()}`);
		}
		await stopWireproxy();
		throw err;
	}
	await sleep(200);
	if (exitCode !== null || !isPidAlive(child.pid)) {
		await stopWireproxy();
		throw new Error(`wireproxy exited (code ${exitCode}). ${readLogTail()}`);
	}
	try {
		fs.closeSync(logFd);
	} catch {}
}

let epoxyProc = null;

function startEpoxy(socksUrl) {
	const env = { ...process.env, RUST_LOG: process.env.RUST_LOG || "info" };
	if (socksUrl) env.SOCKS5_URL = socksUrl;
	else delete env.SOCKS5_URL;
	try {
		epoxyProc = spawn(EPOXY_BIN, [EPOXY_CONFIG], { env, stdio: "inherit" });
		epoxyProc.on("error", (err) => {
			console.error("[hyperjet-api] epoxy-server failed to start:", err.message);
		});
		epoxyProc.on("exit", (code, signal) => {
			if (epoxyProc && !epoxyProc.expectedExit) {
				console.error(`[hyperjet-api] epoxy-server exited (code ${code}, signal ${signal || "none"})`);
			}
		});
	} catch (err) {
		console.error("[hyperjet-api] epoxy-server failed to start:", err.message);
	}
}

async function restartEpoxy(socksUrl) {
	const old = epoxyProc;
	epoxyProc = null;
	if (old && old.exitCode === null) {
		old.expectedExit = true;
		try {
			old.kill("SIGTERM");
		} catch {}
		const deadline = Date.now() + 3000;
		while (Date.now() < deadline && old.exitCode === null) await sleep(100);
		if (old.exitCode === null) {
			try {
				old.kill("SIGKILL");
			} catch {}
		}
	}
	const closed = await waitForPortClosed(EPOXY_PORT, 4000);
	if (!closed) console.warn("[hyperjet-api] epoxy port is still busy after stop; starting a new process anyway");
	startEpoxy(socksUrl);
	try {
		await waitForPort(EPOXY_PORT, 12000, "epoxy-server");
	} catch (err) {
		console.warn("[hyperjet-api] " + err.message);
	}
}

function badRequest(message) {
	const err = new Error(message);
	err.statusCode = 400;
	return err;
}

function normalizeWireGuardConfig(raw, label) {
	const allowedInterface = new Set(["PrivateKey", "Address", "DNS", "MTU", "ListenPort"]);
	const allowedPeer = new Set(["PublicKey", "PresharedKey", "AllowedIPs", "Endpoint", "PersistentKeepalive"]);
	const sections = { interface: new Map(), peer: new Map() };
	let current = null;
	let sawPeer = false;
	const add = (map, key, value) => {
		value = value.trim();
		if (!value) return;
		if (map.has(key)) map.set(key, map.get(key) + ", " + value);
		else map.set(key, value);
	};
	for (const rawLine of String(raw).split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#") || line.startsWith(";")) continue;
		if (/^\[.+\]$/.test(line)) {
			const name = line.slice(1, -1).trim().toLowerCase();
			if (name === "interface") current = sections.interface;
			else if (name === "peer") {
				current = sawPeer ? null : sections.peer;
				sawPeer = true;
			} else current = null;
			continue;
		}
		if (!current) continue;
		const eq = line.indexOf("=");
		if (eq < 0) continue;
		const key = line.slice(0, eq).trim();
		let value = line.slice(eq + 1).trim();
		const hash = value.search(/\s[#;]/);
		if (hash >= 0) value = value.slice(0, hash).trim();
		if (current === sections.interface && allowedInterface.has(key)) add(current, key, value);
		if (current === sections.peer && allowedPeer.has(key)) add(current, key, value);
	}
	for (const key of ["PrivateKey", "Address"]) {
		if (!sections.interface.get(key)) throw badRequest(`The ${label} WireGuard config is missing Interface.${key}.`);
	}
	for (const key of ["PublicKey", "Endpoint"]) {
		if (!sections.peer.get(key)) throw badRequest(`The ${label} WireGuard config is missing Peer.${key}.`);
	}
	if (!sections.peer.get("AllowedIPs")) sections.peer.set("AllowedIPs", "0.0.0.0/0, ::/0");
	if (!sections.peer.get("PersistentKeepalive")) sections.peer.set("PersistentKeepalive", "25");
	const order = {
		interface: ["PrivateKey", "Address", "DNS", "MTU", "ListenPort"],
		peer: ["PublicKey", "PresharedKey", "AllowedIPs", "Endpoint", "PersistentKeepalive"],
	};
	const lines = ["# Generated by HyperJet from the VPN config added in Settings"];
	for (const [section, title] of [
		["interface", "Interface"],
		["peer", "Peer"],
	]) {
		lines.push(`[${title}]`);
		for (const key of order[section]) {
			const value = sections[section].get(key);
			if (value) lines.push(`${key} = ${value}`);
		}
		lines.push("");
	}
	let endpoint = "";
	const endpointMatch = lines.join("\n").match(/^Endpoint\s*=\s*(.+)$/m);
	if (endpointMatch) {
		const value = endpointMatch[1].trim();
		if (value.startsWith("[")) endpoint = value.slice(0, value.indexOf("]") + 1);
		else endpoint = value.split(":")[0];
	}
	return { normalized: lines.join("\n"), endpoint };
}

async function applyCustomVpn(rawConfig, requestedName) {
	const content = String(rawConfig || "").trim();
	if (!content) throw badRequest("Paste a WireGuard config first.");
	if (Buffer.byteLength(content, "utf8") > MAX_VPN_CONFIG_BYTES) throw badRequest("The VPN config is too large.");
	if (!/\[Interface\]/i.test(content) || !/\[Peer\]/i.test(content)) {
		throw badRequest("This does not look like a WireGuard config. It needs [Interface] and [Peer] sections.");
	}
	const label = String(requestedName || "").trim().slice(0, 40) || "Custom VPN";
	const { normalized, endpoint } = normalizeWireGuardConfig(content, label);
	const wireproxyConfig = normalized + "\n[Socks5]\nBindAddress = 127.0.0.1:" + VPN_PORT + "\n";
	fs.mkdirSync(STATE_DIR, { recursive: true });
	fs.writeFileSync(WIREPROXY_CUSTOM_CONFIG, wireproxyConfig, { mode: 0o600 });
	const test = spawnSync(WIREPROXY_BIN, ["-n", "-c", WIREPROXY_CUSTOM_CONFIG], { encoding: "utf8" });
	if (test.error) throw new Error("wireproxy is not runnable: " + test.error.message);
	if (test.status !== 0) {
		const detail = [test.stdout, test.stderr].filter(Boolean).join("\n").trim().slice(-600);
		throw badRequest("wireproxy rejected this config. " + detail);
	}
	await startWireproxy(WIREPROXY_CUSTOM_CONFIG);
	const socksUrl = `socks5://127.0.0.1:${VPN_PORT}`;
	activeSocks = parseSocks5(socksUrl);
	vpnState = { active: true, name: label, label };
	const status = {
		profile: "custom",
		label,
		transport: "wireguard",
		ready: true,
		socks5: `127.0.0.1:${VPN_PORT}`,
		endpoint: endpoint || null,
		detail: `${label} WireGuard tunnel handles proxy traffic and DuckDuckGo suggestions. Wireproxy supports TCP only; UDP is not carried by this profile.`,
		custom: true,
		updatedAt: new Date().toISOString(),
	};
	writeEgressStatus(status);
	fs.writeFileSync(CUSTOM_VPN_MARKER, JSON.stringify({ active: true, name: label, label }), { mode: 0o600 });
	try {
		await restartEpoxy(socksUrl);
	} catch (err) {
		console.warn("[hyperjet-api] could not restart epoxy-server for the custom VPN:", err.message);
	}
	return readEgressStatus();
}

async function clearCustomVpn() {
	await stopWireproxy();
	vpnState = { active: false, name: "", label: "" };
	activeSocks = baseSocks;
	try {
		fs.rmSync(CUSTOM_VPN_MARKER, { force: true });
		fs.rmSync(WIREPROXY_CUSTOM_CONFIG, { force: true });
	} catch {}
	const base = baseStatus || fallbackBaseStatus();
	let restoredSocksUrl = SOCKS5_RAW;
	if (base.transport === "wireguard") {
		if (fs.existsSync(WIREPROXY_ENV_CONFIG)) {
			try {
				await startWireproxy(WIREPROXY_ENV_CONFIG);
				restoredSocksUrl = `socks5://127.0.0.1:${VPN_PORT}`;
			} catch (err) {
				console.warn("[hyperjet-api] could not restore the server VPN profile:", err.message);
			}
		} else {
			console.warn("[hyperjet-api] server VPN config file is missing; using direct egress");
			restoredSocksUrl = "";
		}
	}
	const restored = { ...base, updatedAt: new Date().toISOString() };
	delete restored.configurable;
	delete restored.custom;
	writeEgressStatus(restored);
	try {
		await restartEpoxy(restoredSocksUrl);
	} catch (err) {
		console.warn("[hyperjet-api] could not restore epoxy-server egress:", err.message);
	}
	return readEgressStatus();
}

let vpnQueue = Promise.resolve();
function runVpnOp(fn) {
	const next = vpnQueue.then(fn, fn);
	vpnQueue = next.catch(() => {});
	return next;
}

function readJsonBody(req, limit = 65536) {
	return new Promise((resolve, reject) => {
		let raw = "";
		let size = 0;
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > limit) {
				const err = new Error("Request body is too large.");
				err.statusCode = 413;
				reject(err);
				req.destroy();
				return;
			}
			raw += chunk;
		});
		req.on("end", () => {
			try {
				resolve(raw ? JSON.parse(raw) : {});
			} catch {
				const err = new Error("Invalid JSON body.");
				err.statusCode = 400;
				reject(err);
			}
		});
		req.on("error", reject);
	});
}

const server = http.createServer(async (req, res) => {
	try {
		const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
		if (url.pathname === "/api/vpn") {
			if (req.method === "GET" || req.method === "HEAD") {
				return sendJson(res, 200, {
					configurable: true,
					active: Boolean(vpnState.active),
					name: vpnState.name || "",
					egress: readEgressStatus(),
				});
			}
			if (req.method === "POST") {
				try {
					const body = await readJsonBody(req);
					const egress = await runVpnOp(() => applyCustomVpn(body.config, body.name));
					return sendJson(res, 200, { ok: true, egress });
				} catch (err) {
					const status = err.statusCode || 400;
					console.warn("[hyperjet-api] VPN connect failed:", err?.message || err);
					return sendJson(res, status, { ok: false, error: err?.message || "Could not connect VPN." });
				}
			}
			if (req.method === "DELETE") {
				try {
					const egress = await runVpnOp(() => clearCustomVpn());
					return sendJson(res, 200, { ok: true, egress });
				} catch (err) {
					console.warn("[hyperjet-api] VPN disconnect failed:", err?.message || err);
					return sendJson(res, 500, { ok: false, error: err?.message || "Could not disconnect VPN." });
				}
			}
			return sendJson(res, 405, { error: "method not allowed" });
		}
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
					{ query: raw, suggestions, source: "duckduckgo", egress: activeSocks ? "socks5" : "direct" },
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

fs.mkdirSync(RUNTIME_DIR, { recursive: true });
const initialEpoxySocks = vpnState.active ? `socks5://127.0.0.1:${VPN_PORT}` : SOCKS5_RAW;
console.log(
	"[hyperjet-api] starting epoxy-server with " + (initialEpoxySocks ? "SOCKS5 egress " + initialEpoxySocks : "direct egress")
);
startEpoxy(initialEpoxySocks);

server.listen(PORT, HOST, () => {
	console.log(
		`[hyperjet-api] listening on http://${HOST}:${PORT} (suggestions via ${activeSocks ? `SOCKS5 ${activeSocks.host}:${activeSocks.port}` : "direct egress"})`
	);
});

function shutdown() {
	if (epoxyProc && epoxyProc.exitCode === null) {
		epoxyProc.expectedExit = true;
		try {
			epoxyProc.kill("SIGTERM");
		} catch {}
	}
	server.close(() => process.exit(0));
	setTimeout(() => process.exit(0), 1500).unref();
}
for (const signal of ["SIGINT", "SIGTERM"]) {
	process.on(signal, shutdown);
}
