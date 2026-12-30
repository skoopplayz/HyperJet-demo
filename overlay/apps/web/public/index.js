"use strict";

const CFG = self.HYPERJET_CONFIG;
const form = document.getElementById("sj-form");
const address = document.getElementById("sj-address");
const startForm = document.getElementById("start-form");
const startAddress = document.getElementById("start-address");
const error = document.getElementById("sj-error");
const errorCode = document.getElementById("sj-error-code");
const startPage = document.getElementById("start-page");
const sessionShell = document.getElementById("session-shell");
const navBack = document.getElementById("nav-back");
const navForward = document.getElementById("nav-forward");
const navReload = document.getElementById("nav-reload");
const navHome = document.getElementById("nav-home");
const themeToggle = document.getElementById("theme-toggle");
const settingsButton = document.getElementById("settings-button");
const settingsPanel = document.getElementById("settings-panel");
const settingsBackdrop = document.getElementById("settings-backdrop");
const settingsClose = document.getElementById("settings-close");
const settingsIsolation = document.getElementById("settings-isolation");
const settingsWorkers = document.getElementById("settings-workers");
const settingsCompatLink = document.getElementById("settings-compat-link");
const searchEngine = document.getElementById("search-engine");
const cacheStats = document.getElementById("cache-stats");
const cacheRefresh = document.getElementById("cache-refresh");
const cacheClear = document.getElementById("cache-clear");
const challengeBar = document.getElementById("challenge-bar");
const challengeText = document.getElementById("challenge-text");
const challengeCompat = document.getElementById("challenge-compat");
const challengeCopy = document.getElementById("challenge-copy");
const challengeDismiss = document.getElementById("challenge-dismiss");
const themeChoices = [...document.querySelectorAll("[data-theme-choice]")];
const iframe = document.getElementById("sj-frame");
const pageProgress = document.getElementById("page-progress");
const challengeRetry = document.getElementById("challenge-retry");

const { ScramjetController } = $scramjetLoadController();
const scramjet = new ScramjetController({
	prefix: CFG.proxy.prefix,
	files: CFG.proxy.files,
});
const controllerReady = scramjet.init();
const connection = new BareMux.BareMuxConnection("/baremux/worker.js");

const SEARCH_ENGINES = {
	duckduckgo: { label: "DuckDuckGo", template: "https://duckduckgo.com/?q=%s" },
	google: { label: "Google", template: "https://www.google.com/search?q=%s" },
	bing: { label: "Bing", template: "https://www.bing.com/search?q=%s" },
	brave: { label: "Brave Search", template: "https://search.brave.com/search?q=%s" },
};
const SEARCH_KEY = "hyperjet:search";
const THEME_KEY = "hyperjet:theme";
const darkMedia = window.matchMedia("(prefers-color-scheme: dark)");

let transportPromise = null;
let frame = null;
let currentTarget = "";
let historyStack = [];
let historyIndex = -1;
let dismissedChallengeFor = null;
let statsRequestId = 0;
let clearRequestId = 0;
let loadTimer = 0;
let loadedTarget = "";
let retriedTarget = "";
let loadNotice = null;

function wispUrl() {
	return (location.protocol === "https:" ? "wss" : "ws") + "://" + location.host + CFG.proxy.wispUrl;
}

async function ensureTransport(preferFresh = false) {
	if (preferFresh) transportPromise = null;
	if (!transportPromise) {
		transportPromise = (async () => {
			const transportPath = CFG.proxy.transportUrl;
			// Always configure the transport for this page load. A previous page
			// can leave the SharedWorker's stored path matching while its Wisp
			// WebSocket is closed, which makes every request fail with
			// "Wisp: MuxTaskEnded". Re-setting it opens a fresh connection.
			await connection.setTransport(transportPath, [
				{
					wisp: wispUrl(),
					wisp_v2: true,
					udp_extension_required: false,
				},
			]);
			await controllerReady;
		})().catch((err) => {
			transportPromise = null;
			throw err;
		});
	}
	return transportPromise;
}

function setPageLoading(active) {
	if (pageProgress) pageProgress.hidden = !active;
}

function showLoadNotice(target, message) {
	loadNotice = { target, message };
	challengeBar.dataset.challengeType = "load";
	challengeText.textContent = message;
	challengeRetry.hidden = false;
	challengeBar.hidden = false;
	setPageLoading(false);
}

function checkBlankPage(target) {
	if (target !== currentTarget || sessionShell.hidden) return;
	if (loadedTarget !== target) return;
	let doc;
	try {
		doc = iframe.contentDocument;
	} catch {
		return;
	}
	if (!doc) return;
	const title = (doc.title || "").trim();
	const text = (doc.body?.innerText || "").trim();
	const children = doc.body ? doc.body.children.length : 0;
	if (title.length > 0 || text.length > 0 || children > 0) return;
	showLoadNotice(
		target,
		"This page returned an empty response. The site may be blocking the proxy or limiting requests. Tap Try again."
	);
}

function retryNavigationOnce(target) {
	if (retriedTarget !== target) {
		retriedTarget = target;
		setPageLoading(true);
		ensureTransport(true)
			.then(() => {
				if (currentTarget !== target || !frame || sessionShell.hidden) return;
				loadedTarget = "";
				armLoadWatchdog(target);
				frame.go(target);
			})
			.catch(() => {
				showLoadNotice(target, "This page did not load. Check your connection and tap Try again.");
			});
		return;
	}
	showLoadNotice(
		target,
		"This page did not load in time. The site may be slow or blocking the proxy. Tap Try again."
	);
}

function armLoadWatchdog(target) {
	clearTimeout(loadTimer);
	loadedTarget = "";
	loadTimer = setTimeout(() => {
		if (currentTarget === target && loadedTarget !== target && !sessionShell.hidden) {
			retryNavigationOnce(target);
		}
	}, 25000);
}

function showError(message, err) {
	error.textContent = message;
	errorCode.textContent = err ? err.stack || err.message || String(err) : "";
}

function hideError() {
	error.textContent = "";
	errorCode.textContent = "";
}

function decodeIframeUrl(raw) {
	try {
		const url = new URL(raw);
		if (url.origin !== location.origin || !url.pathname.startsWith(CFG.proxy.prefix)) return null;
		let decoded = decodeURIComponent(url.pathname.slice(CFG.proxy.prefix.length));
		if (url.search) decoded += url.search;
		if (url.hash) decoded += url.hash;
		const target = new URL(decoded);
		if (target.protocol !== "http:" && target.protocol !== "https:") return null;
		return target.href;
	} catch {
		return null;
	}
}

function updateTitle(target) {
	if (!target) {
		document.title = "HyperJet";
		return;
	}
	try {
		document.title = new URL(target).hostname + " · HyperJet";
	} catch {
		document.title = "HyperJet";
	}
}

function updateAddress(target) {
	if (document.activeElement !== address) address.value = target || "";
}

function updateNav() {
	const browsing = !sessionShell.hidden && !!currentTarget;
	navBack.disabled = !browsing || historyIndex <= 0;
	navForward.disabled = !browsing || historyIndex >= historyStack.length - 1;
	navReload.disabled = !browsing;
}

function showSession(target) {
	startPage.hidden = true;
	sessionShell.hidden = false;
	document.body.classList.add("session-open");
	updateAddress(target);
	updateTitle(target);
	updateNav();
	if (!frame) {
		frame = scramjet.createFrame(iframe);
		frame.frame.id = "sj-frame";
	}
}

function showStartPage() {
	sessionShell.hidden = true;
	startPage.hidden = false;
	document.body.classList.remove("session-open");
	currentTarget = "";
	clearTimeout(loadTimer);
	loadedTarget = "";
	loadNotice = null;
	setPageLoading(false);
	hideChallenge();
	updateAddress("");
	updateTitle("");
	updateNav();
	startAddress.focus();
}

function readSearchKey() {
	try {
		const stored = localStorage.getItem(SEARCH_KEY);
		if (stored && SEARCH_ENGINES[stored]) return stored;
	} catch {}
	for (const [key, engine] of Object.entries(SEARCH_ENGINES)) {
		if (engine.template === CFG.proxy.searchTemplate) return key;
	}
	return "duckduckgo";
}

function searchTemplate() {
	return SEARCH_ENGINES[readSearchKey()].template;
}

function updateSearchPlaceholders() {
	const label = SEARCH_ENGINES[readSearchKey()].label;
	startAddress.placeholder = "Search with " + label + " or type a URL";
	address.placeholder = "Search or enter address";
}

async function launch(rawInput, { fromHistory = false } = {}) {
	const input = String(rawInput || "").trim();
	if (!input) return;
	hideError();
	try {
		let controlled = false;
		for (let attempt = 0; attempt < 3 && !controlled; attempt++) {
			controlled = await registerSW();
			if (!controlled) await new Promise((done) => setTimeout(done, 350));
		}
		if (!controlled) {
			throw new Error("The service worker did not take control. Reload the page and try again.");
		}
		try {
			// A fresh Wisp connection each time avoids stale sockets after the
			// phone sleeps or switches between Wi-Fi and mobile data.
			await ensureTransport(true);
		} catch (transportErr) {
			await new Promise((done) => setTimeout(done, 300));
			await ensureTransport(true);
		}

		const target = new URL(search(input, searchTemplate())).href;
		if (!fromHistory) {
			historyStack = historyStack.slice(0, historyIndex + 1);
			historyStack.push(target);
			historyIndex = historyStack.length - 1;
		}
		currentTarget = target;
		dismissedChallengeFor = null;
		loadNotice = null;
		hideChallenge();
		setPageLoading(true);
		showSession(target);
		armLoadWatchdog(target);
		frame.go(target);
	} catch (err) {
		showStartPage();
		showError("Could not open this address.", err);
		console.error("[hyperjet]", err);
	}
}

form.addEventListener("submit", (event) => {
	event.preventDefault();
	address.blur();
	launch(address.value);
});

startForm.addEventListener("submit", (event) => {
	event.preventDefault();
	startAddress.blur();
	launch(startAddress.value);
});

navBack.addEventListener("click", () => {
	if (historyIndex <= 0) return;
	historyIndex--;
	launch(historyStack[historyIndex], { fromHistory: true });
});

navForward.addEventListener("click", () => {
	if (historyIndex >= historyStack.length - 1) return;
	historyIndex++;
	launch(historyStack[historyIndex], { fromHistory: true });
});

navReload.addEventListener("click", () => {
	if (currentTarget) launch(currentTarget, { fromHistory: true });
});

navHome.addEventListener("click", showStartPage);

address.addEventListener("focus", () => address.select());

iframe.addEventListener("load", () => {
	if (sessionShell.hidden) return;
	let actual = null;
	try {
		actual = decodeIframeUrl(iframe.contentWindow.location.href);
	} catch {}
	if (actual && actual !== currentTarget) {
		currentTarget = actual;
		historyStack = historyStack.slice(0, historyIndex + 1);
		historyStack.push(actual);
		historyIndex = historyStack.length - 1;
		dismissedChallengeFor = null;
		updateAddress(actual);
		updateTitle(actual);
		updateNav();
	}
	clearTimeout(loadTimer);
	setPageLoading(false);
	loadedTarget = currentTarget;
	const loaded = currentTarget;
	setTimeout(() => checkBlankPage(loaded), 2500);
	checkChallenge();
	setTimeout(checkChallenge, 1200);
	setTimeout(checkChallenge, 3000);
});

function renderCompatibility() {
	const enabled = CFG.compatibility?.enabled !== false;
	const url = CFG.compatibility?.url || "/compat/";
	const label = CFG.compatibility?.label || "Compatibility Mode";
	const hint = CFG.compatibility?.hint || "";
	if (!enabled) {
		settingsCompatLink.hidden = true;
		challengeCompat.hidden = true;
		return;
	}
	settingsCompatLink.href = url;
	settingsCompatLink.textContent = "";
	const compatIcon = document.createElement("span");
	compatIcon.className = "material-icons-round";
	compatIcon.setAttribute("aria-hidden", "true");
	compatIcon.textContent = "open_in_new";
	settingsCompatLink.append(compatIcon, " ", label);
	settingsCompatLink.title = hint;
	settingsCompatLink.hidden = false;
	challengeCompat.href = url;
	challengeCompat.hidden = false;
}

function renderIsolation() {
	const isolated = self.crossOriginIsolated === true;
	const text = "Isolation: " + (isolated ? "on" : "off");
	settingsIsolation.textContent = text;
	settingsIsolation.title = isolated
		? "SharedArrayBuffer is available to the worker rewriter pool."
		: "COOP/COEP headers are missing; the rewriter pool still works without the shared scheduler.";
	settingsWorkers.textContent = String(CFG.features?.rewriteWorkers || 3);
}

/* Theme and search settings */

function getThemePref() {
	try {
		const stored = localStorage.getItem(THEME_KEY);
		if (stored === "light" || stored === "dark" || stored === "system") return stored;
	} catch {}
	return "system";
}

function applyTheme(pref) {
	const resolved = pref === "dark" || (pref === "system" && darkMedia.matches) ? "dark" : "light";
	document.documentElement.dataset.theme = resolved;
	document.documentElement.dataset.themePref = pref;
	themeToggle.title = resolved === "dark" ? "Switch to light mode" : "Switch to dark mode";
	themeToggle.setAttribute(
		"aria-label",
		resolved === "dark" ? "Switch to light mode" : "Switch to dark mode"
	);
	for (const choice of themeChoices) {
		const active = choice.dataset.themeChoice === pref;
		choice.classList.toggle("active", active);
		choice.setAttribute("aria-checked", active ? "true" : "false");
	}
}

function setThemePref(pref) {
	try {
		localStorage.setItem(THEME_KEY, pref);
	} catch {}
	applyTheme(pref);
}

themeToggle.addEventListener("click", () => {
	const resolved = document.documentElement.dataset.theme;
	setThemePref(resolved === "dark" ? "light" : "dark");
});

for (const choice of themeChoices) {
	choice.addEventListener("click", () => setThemePref(choice.dataset.themeChoice));
}

darkMedia.addEventListener("change", () => {
	if (getThemePref() === "system") applyTheme("system");
});

function renderSearchEngines() {
	for (const [key, engine] of Object.entries(SEARCH_ENGINES)) {
		const option = document.createElement("option");
		option.value = key;
		option.textContent = engine.label;
		searchEngine.appendChild(option);
	}
	searchEngine.value = readSearchKey();
	updateSearchPlaceholders();
}

searchEngine.addEventListener("change", () => {
	try {
		localStorage.setItem(SEARCH_KEY, searchEngine.value);
	} catch {}
	updateSearchPlaceholders();
});

/* Settings panel and cache controls */

function openSettings() {
	settingsPanel.hidden = false;
	settingsBackdrop.hidden = false;
	settingsButton.setAttribute("aria-expanded", "true");
	refreshCacheStats();
	settingsClose.focus();
}

function closeSettings() {
	settingsPanel.hidden = true;
	settingsBackdrop.hidden = true;
	settingsButton.setAttribute("aria-expanded", "false");
	settingsButton.focus();
}

settingsButton.addEventListener("click", openSettings);
settingsClose.addEventListener("click", closeSettings);
settingsBackdrop.addEventListener("click", closeSettings);
document.addEventListener("keydown", (event) => {
	if (event.key === "Escape" && !settingsPanel.hidden) closeSettings();
});

function formatBytes(value) {
	const bytes = Number(value) || 0;
	if (bytes < 1024) return bytes + " B";
	if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
	return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

async function postToServiceWorker(message) {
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
	target.postMessage(message);
	return true;
}

function refreshCacheStats() {
	if (CFG.features?.edgeCache === false) {
		cacheStats.textContent = "Edge cache is disabled in config.js.";
		return;
	}
	statsRequestId = Math.floor(Math.random() * 1e9) + 1;
	cacheStats.textContent = "Checking cache…";
	postToServiceWorker({ type: "hyperjet:cache-stats", id: statsRequestId }).then((sent) => {
		if (!sent) cacheStats.textContent = "Service Worker is not ready yet.";
	});
}

cacheRefresh.addEventListener("click", refreshCacheStats);

cacheClear.addEventListener("click", async () => {
	clearRequestId = Math.floor(Math.random() * 1e9) + 1;
	cacheClear.disabled = true;
	cacheStats.textContent = "Clearing cache…";
	const sent = await postToServiceWorker({ type: "hyperjet:cache-clear", id: clearRequestId });
	if (!sent) {
		cacheClear.disabled = false;
		cacheStats.textContent = "Service Worker is not ready yet.";
	}
});

if (navigator.serviceWorker) {
	navigator.serviceWorker.addEventListener("message", (event) => {
		const data = event.data;
		if (!data || typeof data !== "object") return;
		if (data.type === "hyperjet:cache-stats" && data.id === statsRequestId) {
			if (data.error) {
				cacheStats.textContent = "Cache status failed: " + data.error;
			} else if (data.stats) {
				cacheStats.textContent =
					(data.stats.entries || 0) +
					" / " +
					(data.stats.maxEntries || 0) +
					" entries · " +
					formatBytes(data.stats.bytes) +
					" / " +
					formatBytes(data.stats.maxBytes);
			}
		} else if (data.type === "hyperjet:cache-clear" && data.id === clearRequestId) {
			cacheClear.disabled = false;
			cacheStats.textContent = data.error ? "Clear failed: " + data.error : "Cache cleared.";
			if (!data.error) refreshCacheStats();
		}
	});
}

/* CAPTCHA and Cloudflare challenge detection */

function hideChallenge() {
	challengeBar.hidden = true;
	challengeText.textContent = "";
	challengeRetry.hidden = true;
	loadNotice = null;
}

function inspectChallenge() {
	if (sessionShell.hidden) return null;
	let doc;
	try {
		doc = iframe.contentDocument;
	} catch {
		return null;
	}
	if (!doc) return null;

	const title = (doc.title || "").toLowerCase();
	const bodyText = (doc.body?.innerText || "").slice(0, 8000).toLowerCase();
	const has = (selector) => {
		try {
			return !!doc.querySelector(selector);
		} catch {
			return false;
		}
	};

	const cloudflareTitle =
		title.includes("just a moment") ||
		title.includes("attention required") && title.includes("cloudflare") ||
		title.includes("checking your browser");
	const cloudflareText =
		bodyText.includes("checking if the site connection is secure") ||
		bodyText.includes("verify you are human") ||
		bodyText.includes("enable javascript and cookies to continue") ||
		bodyText.includes("cf-challenge") ||
		bodyText.includes("cloudflare ray id");
	const cloudflareElement =
		has("#challenge-form") ||
		has("#challenge-running") ||
		has("#cf-challenge-running") ||
		has(".cf-turnstile") ||
		has('iframe[src*="challenges.cloudflare.com"]') ||
		has('script[src*="challenges.cloudflare.com"]');

	if (cloudflareTitle || cloudflareElement || (title.includes("cloudflare") && cloudflareText)) {
		const blocked = title.includes("attention required") || bodyText.includes("you have been blocked");
		return {
			type: "cloudflare",
			message: blocked
				? "Cloudflare blocked this request from the proxy network. Try Compatibility Mode with a residential SOCKS5 proxy."
				: "Cloudflare check detected. Proxy pages usually cannot finish this check. Open Compatibility Mode and solve it in a real browser.",
		};
	}

	if (
		has('iframe[src*="google.com/recaptcha"]') ||
		has('iframe[src*="recaptcha.net/recaptcha"]') ||
		has(".g-recaptcha") ||
		has("#g-recaptcha-response")
	) {
		return {
			type: "recaptcha",
			message: "This page includes a reCAPTCHA. If it keeps failing, open Compatibility Mode and finish it in a real browser.",
		};
	}

	if (has('iframe[src*="hcaptcha.com"]') || has(".h-captcha")) {
		return {
			type: "hcaptcha",
			message: "This page includes an hCaptcha. If it keeps failing, open Compatibility Mode and finish it in a real browser.",
		};
	}

	if (
		has('iframe[src*="challenges.cloudflare.com"]') ||
		has(".cf-turnstile") ||
		bodyText.includes("verify you are human") ||
		bodyText.includes("complete the security check") ||
		bodyText.includes("are you a robot")
	) {
		return {
			type: "captcha",
			message: "This page asks for a CAPTCHA or browser check. Use Compatibility Mode if it does not pass here.",
		};
	}

	return null;
}

function checkChallenge() {
	if (sessionShell.hidden || !currentTarget) {
		hideChallenge();
		return;
	}
	if (dismissedChallengeFor === currentTarget) {
		hideChallenge();
		return;
	}
	const detected = inspectChallenge();
	if (!detected) {
		if (loadNotice && loadNotice.target === currentTarget) {
			challengeBar.dataset.challengeType = "load";
			challengeText.textContent = loadNotice.message;
			challengeRetry.hidden = false;
			challengeBar.hidden = false;
		} else {
			hideChallenge();
		}
		return;
	}
	loadNotice = null;
	challengeBar.dataset.challengeType = detected.type;
	challengeRetry.hidden = true;
	challengeText.textContent = detected.message;
	challengeBar.hidden = false;
}

challengeDismiss.addEventListener("click", () => {
	dismissedChallengeFor = currentTarget;
	hideChallenge();
});

challengeRetry.addEventListener("click", () => {
	if (!currentTarget) return;
	retriedTarget = "";
	hideChallenge();
	launch(currentTarget, { fromHistory: true });
});

challengeCopy.addEventListener("click", async () => {
	if (!currentTarget) return;
	try {
		await navigator.clipboard.writeText(currentTarget);
		challengeCopy.textContent = "Copied";
		setTimeout(() => (challengeCopy.textContent = "Copy link"), 1600);
	} catch {
		challengeCopy.textContent = "Copy failed";
		setTimeout(() => (challengeCopy.textContent = "Copy link"), 1600);
	}
});

setInterval(() => {
	if (!sessionShell.hidden) checkChallenge();
}, 2500);

/**
 * Warm the Wisp path for a URL without downloading a page body. Called by
 * prefetch.js after a short hover intent.
 */
window.hyperjetWarmUrl = async (raw) => {
	const controlled = await registerSW();
	if (!controlled) return;
	await ensureTransport();
	const target = search(raw, searchTemplate());
	const encoded = scramjet.encodeUrl(new URL(target));
	await fetch(encoded, {
		method: "HEAD",
		mode: "cors",
		credentials: "omit",
		cache: "no-store",
		headers: { "X-HyperJet-Prefetch": "1" },
	});
};

window.hyperjetEnsureTransport = ensureTransport;

searchEngine.value = readSearchKey();
renderCompatibility();
renderIsolation();
renderSearchEngines();
applyTheme(getThemePref());
updateNav();

// Warm the service worker and transport after the start page has painted.
// Waiting for load + idle keeps the first view fast on slow mobile links.
let warmPromise = null;
function startWarmUp() {
	if (!warmPromise) {
		warmPromise = registerSW()
			.then(async (controlled) => {
				if (controlled) await ensureTransport();
			})
			.catch((err) => {
				warmPromise = null;
				console.debug("[hyperjet] background warm-up skipped:", err?.message || err);
			});
	}
	return warmPromise;
}
window.hyperjetReady = new Promise((resolve) => {
	const begin = () => {
		const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 1200));
		idle(() => resolve(startWarmUp()), { timeout: 2500 });
	};
	if (document.readyState === "complete") begin();
	else window.addEventListener("load", begin, { once: true });
});
for (const input of [startAddress, address]) {
	input.addEventListener("focus", startWarmUp, { once: true });
	input.addEventListener("pointerdown", startWarmUp, { once: true });
}
