"use strict";

// HyperJet v2 branded error page and automatic tier fallback.
//
// Replaces stock proxy failures with a Material-style HyperJet error card that
// names the reason, the active tier, and the next step. When the active tier
// keeps failing, a countdown switches the tab to the next tier:
//   1 (Scramjet) -> 2 (safe rewrite) -> 3 (Neko Compatibility Mode).
// The router never overrides a tier the user picked by hand.

(function () {
	const CFG = self.HYPERJET_CONFIG || {};
	const Tiers = window.HyperJetTiers;
	if (!Tiers) return;

	const REASONS = {
		"rewrite-crash": "The page could not be rewritten. The upstream HTML or script broke the proxy rewriter.",
		"upstream-timeout": "The upstream site or the proxy egress did not answer in time.",
		"tls-handshake": "The TLS handshake with the upstream site failed.",
		"egress-error": "The proxy egress refused or dropped the connection.",
		"http-block": "The site returned 403 or 503 to the proxy network.",
		challenge: "The site presented an anti-bot or CAPTCHA check that cannot finish inside a proxy page.",
		"launch-error": "HyperJet could not open this address.",
		unknown: "This page failed to load through the active tier.",
	};
	const AUTO_FALLBACK_SECONDS = 5;
	const CHECK_INTERVAL_MS = 1500;
	const iframe = document.getElementById("sj-frame");
	const sessionShell = document.getElementById("session-shell");
	const address = document.getElementById("sj-address");
	const form = document.getElementById("sj-form");
	const shellError = document.getElementById("sj-error");

	let overlay = null;
	let parts = null;
	let active = null;
	let checkTimer = null;
	let lastChallengeKey = "";

	function compatConfig() {
		const compat = CFG.compatibility || {};
		return {
			enabled: compat.enabled !== false,
			url: compat.url || "/compat/",
			label: compat.label || "Compatibility Mode",
		};
	}

	function currentTarget() {
		if (address && address.value) return address.value;
		try {
			const raw = iframe.contentWindow.location.href;
			if (iframe.contentWindow.location.origin === location.origin) {
				const prefix = CFG.proxy?.prefix || "/scramjet/";
				if (raw.startsWith(location.origin + prefix)) {
					return decodeURIComponent(raw.slice((location.origin + prefix).length));
				}
			}
		} catch {}
		return "";
	}

	function classifyError(message) {
		const text = String(message || "").toLowerCase();
		if (!text) return "unknown";
		if (text.includes("timeout") || text.includes("timed out")) return "upstream-timeout";
		if (text.includes("tls") || text.includes("certificate") || text.includes("handshake")) return "tls-handshake";
		if (text.includes("403") || text.includes("503") || text.includes("blocked") || text.includes("forbidden")) {
			return "http-block";
		}
		if (text.includes("rewrite") || text.includes("wasm") || text.includes("rewriter")) return "rewrite-crash";
		if (
			text.includes("wisp") ||
			text.includes("socks") ||
			text.includes("mux") ||
			text.includes("websocket") ||
			text.includes("econn") ||
			text.includes("network")
		) {
			return "egress-error";
		}
		return "unknown";
	}

	function buildOverlay() {
		if (overlay) return overlay;
		overlay = document.createElement("div");
		overlay.id = "hj-error-overlay";
		overlay.className = "hj-error-overlay";
		overlay.hidden = true;
		overlay.setAttribute("role", "alertdialog");
		overlay.setAttribute("aria-modal", "true");
		overlay.setAttribute("aria-labelledby", "hj-error-title");
		overlay.innerHTML =
			'<section class="hj-error-card">' +
			'<img alt="HyperJet" class="hj-error-logo" id="hj-error-logo" />' +
			'<span class="hj-error-chip" id="hj-error-chip"></span>' +
			'<h1 class="hj-error-title" id="hj-error-title">This page did not load</h1>' +
			'<p class="hj-error-reason" id="hj-error-reason"></p>' +
			'<p class="hj-error-target" id="hj-error-target"></p>' +
			'<p class="hj-error-timer" id="hj-error-timer" role="status"></p>' +
			'<div class="hj-error-actions">' +
			'<button type="button" class="hj-btn primary" id="hj-error-retry">Retry</button>' +
			'<button type="button" class="hj-btn tonal" id="hj-error-next">Force next tier</button>' +
			'<button type="button" class="hj-btn" id="hj-error-neko">Open in Neko Compatibility Mode</button>' +
			'<button type="button" class="hj-btn" id="hj-error-inspect">Inspect in DevTools</button>' +
			'<button type="button" class="hj-btn" id="hj-error-details" aria-expanded="false">Details</button>' +
			"</div>" +
			'<pre class="hj-error-details" id="hj-error-detail-text" hidden></pre>' +
			"</section>";
		document.body.appendChild(overlay);
		parts = {
			chip: overlay.querySelector("#hj-error-chip"),
			reason: overlay.querySelector("#hj-error-reason"),
			target: overlay.querySelector("#hj-error-target"),
			timer: overlay.querySelector("#hj-error-timer"),
			retry: overlay.querySelector("#hj-error-retry"),
			next: overlay.querySelector("#hj-error-next"),
			neko: overlay.querySelector("#hj-error-neko"),
			inspect: overlay.querySelector("#hj-error-inspect"),
			logo: overlay.querySelector("#hj-error-logo"),
			details: overlay.querySelector("#hj-error-details"),
			detailText: overlay.querySelector("#hj-error-detail-text"),
		};
		// Use the bitmap logo when the deployment ships it, else the SVG logo.
		parts.logo.addEventListener("error", () => {
			if (parts.logo.dataset.fallback) return;
			parts.logo.dataset.fallback = "1";
			parts.logo.src = "/hyperjet-logo.svg";
		});
		parts.logo.src = "/hyperjet.png";
		parts.retry.addEventListener("click", () => {
			const target = active?.target || currentTarget();
			hide();
			reloadTarget(target);
		});
		parts.next.addEventListener("click", () => {
			if (!active) return;
			const next = Tiers.nextTier(active.tier);
			applyTier(next, { manual: true });
		});
		parts.neko.addEventListener("click", () => {
			openCompat();
		});
		parts.inspect.addEventListener("click", () => {
			if (window.HyperJetDevTools) window.HyperJetDevTools.open();
		});
		parts.details.addEventListener("click", () => {
			const open = parts.detailText.hidden;
			parts.detailText.hidden = !open;
			parts.details.setAttribute("aria-expanded", open ? "true" : "false");
		});
		return overlay;
	}

	function openCompat() {
		const compat = compatConfig();
		if (!compat.enabled) return;
		window.open(compat.url, "_blank", "noopener");
	}

	function reloadTarget(target) {
		if (!target || !form || !address) return;
		address.value = target;
		form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
	}

	function hide() {
		if (active && active.timer) clearInterval(active.timer);
		active = null;
		if (overlay) overlay.hidden = true;
		lastChallengeKey = "";
	}

	function render() {
		if (!active || !parts) return;
		const compat = compatConfig();
		const tierLabel = Tiers.tierLabel(active.tier);
		parts.chip.textContent = tierLabel;
		parts.reason.textContent = REASONS[active.reasonKey] || REASONS.unknown;
		try {
			const host = Tiers.hostOf(active.target);
			parts.target.textContent = host ? host + (active.target.startsWith("https:") ? " · encrypted" : "") : active.target;
		} catch {
			parts.target.textContent = active.target || "";
		}
		parts.neko.hidden = !compat.enabled;
		parts.inspect.hidden = !window.HyperJetDevTools;
		parts.next.disabled = active.tier >= 3 || (active.tier === 2 && !compat.enabled);
		parts.next.textContent = active.tier >= 3 ? "No lower tier" : "Force next tier";
		parts.detailText.textContent = active.detail || "";
		parts.detailText.hidden = true;
		parts.details.setAttribute("aria-expanded", "false");
	}

	async function applyTier(tier, { manual = false } = {}) {
		if (!active) return;
		const target = active.target;
		const resolved = Tiers.clampTier(tier);
		if (resolved === 3) {
			const compat = compatConfig();
			if (!compat.enabled) return;
			await Tiers.setTier(target, 3, { manual });
			await Tiers.postTierToServiceWorker(3);
			if (parts) parts.timer.textContent = "Opening " + compat.label + " in a new tab…";
			openCompat();
			return;
		}
		await Tiers.setTier(target, resolved, { manual });
		await Tiers.postTierToServiceWorker(resolved);
		hide();
		reloadTarget(target);
	}

	async function reportError(reasonKey, detail, { auto = true } = {}) {
		if (sessionShell && sessionShell.hidden) return;
		const target = currentTarget();
		if (!target) return;
		const tier = Tiers.clampTier(await Tiers.getTier(target));
		const manual = await Tiers.isManual(target);
		buildOverlay();
		active = {
			target,
			host: Tiers.hostOf(target),
			tier,
			reasonKey: reasonKey in REASONS ? reasonKey : "unknown",
			detail: detail || "",
			timer: null,
		};
		render();
		overlay.hidden = false;
		if (parts.retry) parts.retry.focus();

		const compat = compatConfig();
		const next = Tiers.nextTier(tier);
		const canFallback = auto && !manual && tier < 3 && !(next === 3 && !compat.enabled);
		if (!canFallback) {
			parts.timer.textContent = "";
			return;
		}
		let remaining = AUTO_FALLBACK_SECONDS;
		const updateTimer = () => {
			parts.timer.textContent =
				"Falling back to " + Tiers.tierLabel(next) + " in " + remaining + "s. Press Retry or pick a tier to stop.";
		};
		updateTimer();
		active.timer = setInterval(() => {
			remaining -= 1;
			if (remaining > 0) {
				updateTimer();
				return;
			}
			clearInterval(active.timer);
			active.timer = null;
			applyTier(next, { manual: false });
		}, 1000);
	}

	function scanDocument() {
		if (sessionShell && sessionShell.hidden) {
			hide();
			return;
		}
		if (active) return;
		let doc;
		try {
			doc = iframe?.contentDocument;
		} catch {
			return;
		}
		if (!doc) return;
		const title = (doc.title || "").toLowerCase();
		const body = (doc.body?.innerText || "").slice(0, 8000).toLowerCase();
		const has = (selector) => {
			try {
				return !!doc.querySelector(selector);
			} catch {
				return false;
			}
		};

		const challenge =
			title.includes("just a moment") ||
			title.includes("attention required") ||
			title.includes("checking your browser") ||
			body.includes("verify you are human") ||
			body.includes("checking if the site connection is secure") ||
			body.includes("enable javascript and cookies to continue") ||
			has("#challenge-form") ||
			has("#challenge-running") ||
			has(".cf-turnstile") ||
			has('iframe[src*="challenges.cloudflare.com"]') ||
			has('iframe[src*="google.com/recaptcha"]') ||
			has('iframe[src*="hcaptcha.com"]');

		if (challenge) {
			const target = currentTarget();
			const key = target + ":challenge";
			if (key !== lastChallengeKey) {
				lastChallengeKey = key;
				reportError("challenge", "Anti-bot or CAPTCHA check detected at " + target, { auto: true });
			}
			return;
		}

		const markers = [
			"scramjet error",
			"failed to rewrite",
			"error while rewriting",
			"wisp connection failed",
			"could not connect to wisp",
			"mux task ended",
		];
		for (const marker of markers) {
			if (body.includes(marker) || title.includes(marker)) {
				reportError(classifyError(marker), "Detected in page output: " + marker, { auto: true });
				return;
			}
		}
	}

	function onServiceWorkerMessage(event) {
		const data = event.data;
		if (!data || typeof data !== "object") return;
		if (data.type === "hyperjet:fetch-error") {
			const target = currentTarget();
			if (data.url && target && !String(data.url).includes(Tiers.hostOf(target))) return;
			reportError(classifyError(data.reason || data.message), String(data.reason || data.message || ""), { auto: true });
		}
	}

	function setupListeners() {
		if (navigator.serviceWorker) {
			navigator.serviceWorker.addEventListener("message", onServiceWorkerMessage);
		}
		if (iframe) {
			iframe.addEventListener("load", () => {
				// A finished navigation clears a stale error card for another page.
				if (active && currentTarget() !== active.target) hide();
			});
		}
		Tiers.onChange((detail) => {
			if (detail?.type === "tier-change" && active && detail.host === active.host) {
				active.tier = detail.tier;
				render();
			}
		});
		document.addEventListener("hyperjet:tier-manual", (event) => {
			const detail = event.detail || {};
			hide();
			toast("Switching to " + (detail.label || Tiers.tierLabel(detail.tier)));
			applyManualSwitch(detail.target, detail.tier);
		});
		if (shellError) {
			const observer = new MutationObserver(() => {
				const text = (shellError.textContent || "").trim();
				if (text) reportError("launch-error", text, { auto: false });
			});
			observer.observe(shellError, { childList: true, characterData: true, subtree: true });
		}
		checkTimer = setInterval(scanDocument, CHECK_INTERVAL_MS);
	}

	async function applyManualSwitch(target, tier) {
		const resolved = Tiers.clampTier(tier);
		await Tiers.postTierToServiceWorker(resolved);
		if (!target) return;
		if (resolved === 3) {
			openCompat();
			return;
		}
		reloadTarget(target);
	}

	let toastTimer = null;
	function toast(message) {
		let node = document.getElementById("hj-toast");
		if (!node) {
			node = document.createElement("div");
			node.id = "hj-toast";
			node.className = "hj-toast";
			node.setAttribute("role", "status");
			document.body.appendChild(node);
		}
		node.textContent = message;
		node.dataset.show = "true";
		clearTimeout(toastTimer);
		toastTimer = setTimeout(() => {
			node.dataset.show = "false";
		}, 2200);
	}

	setupListeners();

	window.HyperJetErrorPage = {
		show: reportError,
		hide,
		reload: () => reloadTarget(currentTarget()),
		isOpen: () => !!active,
	};
})();
