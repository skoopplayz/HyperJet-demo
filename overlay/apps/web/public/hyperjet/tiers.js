"use strict";

// HyperJet v2 tier router.
//
// Tiers:
//   1  Scramjet with the HyperJet worker rewriter, binary fast path, and cache.
//   2  Stock Scramjet rewrite path (safe mode: no worker rewrite, no fast path).
//   3  Neko Compatibility Mode (real Chromium over the same SOCKS5 egress).
//
// The working tier is remembered per domain in IndexedDB so repeat visits open
// with the engine that already worked. The service worker receives the active
// tier over postMessage so it can pick the matching request path.

(function () {
	const CFG = self.HYPERJET_CONFIG || {};
	const TIER_LABELS = {
		1: "Tier 1 · Scramjet",
		2: "Tier 2 · Safe rewrite",
		3: "Tier 3 · Neko",
	};
	const DB_NAME = "hyperjet-v2";
	const STORE_NAME = "domainTiers";
	const LS_KEY = "hyperjet:tiers:v2";
	const CHANNEL_NAME = "hyperjet-v2";
	const listeners = new Set();
	const state = new Map();
	let dbPromise = null;
	const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel(CHANNEL_NAME) : null;

	function clampTier(value) {
		const tier = Number(value);
		return tier === 1 || tier === 2 || tier === 3 ? tier : 1;
	}

	function hostOf(input) {
		try {
			return new URL(input).hostname.toLowerCase();
		} catch {
			return "";
		}
	}

	function openDb() {
		if (dbPromise) return dbPromise;
		dbPromise = new Promise((resolve) => {
			if (!self.indexedDB) {
				resolve(null);
				return;
			}
			let request;
			try {
				request = indexedDB.open(DB_NAME, 1);
			} catch {
				resolve(null);
				return;
			}
			request.onupgradeneeded = () => {
				const db = request.result;
				if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
			};
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => resolve(null);
		});
		return dbPromise;
	}

	function readLocal() {
		try {
			return JSON.parse(localStorage.getItem(LS_KEY) || "{}") || {};
		} catch {
			return {};
		}
	}

	function writeLocal(all) {
		try {
			localStorage.setItem(LS_KEY, JSON.stringify(all));
		} catch {}
	}

	async function loadRecord(host) {
		if (!host) return null;
		if (state.has(host)) return state.get(host);
		const db = await openDb();
		let record = null;
		if (db) {
			record = await new Promise((resolve) => {
				try {
					const tx = db.transaction(STORE_NAME, "readonly");
					const get = tx.objectStore(STORE_NAME).get(host);
					get.onsuccess = () => resolve(get.result || null);
					get.onerror = () => resolve(null);
				} catch {
					resolve(null);
				}
			});
		}
		if (!record) {
			record = readLocal()[host] || null;
		}
		if (record && record.tier) {
			record.tier = clampTier(record.tier);
			state.set(host, record);
			return record;
		}
		return null;
	}

	async function saveRecord(host, record) {
		if (!host) return;
		state.set(host, record);
		const all = readLocal();
		all[host] = record;
		writeLocal(all);
		const db = await openDb();
		if (!db) return;
		try {
			const tx = db.transaction(STORE_NAME, "readwrite");
			tx.objectStore(STORE_NAME).put(record, host);
		} catch {}
	}

	function emit(type, detail) {
		for (const listener of listeners) {
			try {
				listener({ type, ...detail });
			} catch {}
		}
		if (channel) {
			try {
				channel.postMessage({ type, ...detail });
			} catch {}
		}
	}

	async function postTierToServiceWorker(tier) {
		if (!navigator.serviceWorker) return false;
		let target = navigator.serviceWorker.controller;
		if (!target) {
			try {
				const registration = await navigator.serviceWorker.ready;
				target = registration.active;
			} catch {
				return false;
			}
		}
		if (!target) return false;
		try {
			target.postMessage({ type: "hyperjet:tier", tier: clampTier(tier) });
			return true;
		} catch {
			return false;
		}
	}

	function tierLabel(tier) {
		return TIER_LABELS[clampTier(tier)] || TIER_LABELS[1];
	}

	function nextTier(tier) {
		const current = clampTier(tier);
		return current >= 3 ? 3 : current + 1;
	}

	/**
	 * Return the working tier for a URL or host name. Manual choices and tiers
	 * saved after a successful fallback are returned as-is.
	 */
	async function getTier(input) {
		const host = hostOf(input) || String(input || "").toLowerCase();
		const record = await loadRecord(host);
		const tier = record && record.tier ? clampTier(record.tier) : 1;
		emit("tier-change", { host, tier, info: { label: tierLabel(tier) } });
		return tier;
	}

	/**
	 * Store a tier for a domain. `manual` marks an explicit user choice so the
	 * auto-fallback router never overrides it.
	 */
	async function setTier(input, tier, { manual = false } = {}) {
		const host = hostOf(input) || String(input || "").toLowerCase();
		const record = {
			tier: clampTier(tier),
			manual: manual === true,
			updatedAt: Date.now(),
		};
		await saveRecord(host, record);
		await postTierToServiceWorker(record.tier);
		emit("tier-change", { host, tier: record.tier, manual: record.manual, info: { label: tierLabel(record.tier) } });
		return record;
	}

	async function forgetTier(input) {
		const host = hostOf(input) || String(input || "").toLowerCase();
		state.delete(host);
		const all = readLocal();
		delete all[host];
		writeLocal(all);
		const db = await openDb();
		if (db) {
			try {
				db.transaction(STORE_NAME, "readwrite").objectStore(STORE_NAME).delete(host);
			} catch {}
		}
		await postTierToServiceWorker(1);
		emit("tier-forget", { host });
	}

	async function isManual(input) {
		const host = hostOf(input) || String(input || "").toLowerCase();
		const record = await loadRecord(host);
		return !!(record && record.manual);
	}

	function onChange(listener) {
		listeners.add(listener);
		return () => listeners.delete(listener);
	}

	if (channel) {
		channel.addEventListener("message", (event) => {
			const data = event.data;
			if (!data || typeof data.type !== "string") return;
			for (const listener of listeners) {
				try {
					listener(data);
				} catch {}
			}
		});
	}

	/* Manual override: Ctrl+Alt+1/2/3 switches the active domain tier. */

	document.addEventListener("keydown", async (event) => {
		if (!event.ctrlKey || !event.altKey || event.metaKey || event.shiftKey) return;
		if (event.key !== "1" && event.key !== "2" && event.key !== "3") return;
		const address = document.getElementById("sj-address");
		const target = address && address.value ? address.value : "";
		if (!target) return;
		event.preventDefault();
		let tier = Number(event.key);
		if (tier === 3 && CFG.compatibility?.enabled === false) tier = 2;
		await setTier(target, tier, { manual: true });
		document.dispatchEvent(
			new CustomEvent("hyperjet:tier-manual", {
				detail: { target, tier, label: tierLabel(tier) },
			})
		);
	});

	async function init() {
		return getTier(location.href);
	}

	window.HyperJetTiers = {
		TIER_LABELS,
		clampTier,
		tierLabel,
		nextTier,
		hostOf,
		getTier,
		setTier,
		forgetTier,
		isManual,
		onChange,
		postTierToServiceWorker,
		init,
	};
})();
