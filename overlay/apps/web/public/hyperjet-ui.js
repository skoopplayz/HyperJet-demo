// HyperJet demo UI polish: DuckDuckGo suggestions through /api/suggest and
// live egress/VPN status from /api/egress. Loaded after the upstream index.js.
(function () {
	"use strict";

	const MAX_ITEMS = 8;
	const DEBOUNCE_MS = 200;
	const SUGGEST_CACHE_MS = 5 * 60 * 1000;
	const suggestionCache = new Map();
	const VPN_STORAGE_KEY = "hyperjet:vpn:config";
	const VPN_NAME_KEY = "hyperjet:vpn:name";
	let savedVpnPromptShown = false;
	const egressState = {
		profile: "direct",
		label: "Direct egress",
		transport: "direct",
		detail: "",
		endpoint: null,
		loaded: false,
	};

	function isProbablyUrl(value) {
		const text = value.trim();
		if (!text || /\s/.test(text)) return false;
		if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return true;
		if (/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(text)) return true;
		return /^[^\s/]+\.[a-z]{2,}(?:[/:?#]|$)/i.test(text);
	}

	function highlightText(text, query) {
		const fragment = document.createDocumentFragment();
		const lowerText = text.toLowerCase();
		const lowerQuery = query.toLowerCase();
		const index = lowerQuery ? lowerText.indexOf(lowerQuery) : -1;
		if (index < 0) {
			fragment.append(document.createTextNode(text));
			return fragment;
		}
		if (index > 0) fragment.append(document.createTextNode(text.slice(0, index)));
		const strong = document.createElement("strong");
		strong.textContent = text.slice(index, index + query.length);
		fragment.append(strong);
		if (index + query.length < text.length) {
			fragment.append(document.createTextNode(text.slice(index + query.length)));
		}
		return fragment;
	}

	function createSuggestionController({ input, form, container }) {
		if (!input || !form || !container) return null;
		const listId = container.id;
		let items = [];
		let activeIndex = -1;
		let debounceTimer = 0;
		let requestController = null;
		let lastQuery = "";
		let open = false;

		function fitContainer() {
			const wrap = container.parentElement;
			if (!wrap) return;
			const top = wrap.getBoundingClientRect().bottom + 8;
			const available = Math.max(132, Math.min(380, window.innerHeight - top - 16));
			container.style.maxHeight = `${Math.floor(available)}px`;
		}

		function setExpanded(value) {
			open = value;
			if (value) fitContainer();
			input.setAttribute("aria-expanded", value ? "true" : "false");
			container.hidden = !value;
		}

		function updateActive() {
			const buttons = container.querySelectorAll(".suggestion-item");
			buttons.forEach((button, index) => {
				const active = index === activeIndex;
				button.classList.toggle("active", active);
				button.setAttribute("aria-selected", active ? "true" : "false");
			});
			if (activeIndex >= 0) {
				const activeButton = buttons[activeIndex];
				if (activeButton) {
					input.setAttribute("aria-activedescendant", activeButton.id);
					activeButton.scrollIntoView({ block: "nearest" });
				}
			} else {
				input.removeAttribute("aria-activedescendant");
			}
		}

		function close() {
			activeIndex = -1;
			input.removeAttribute("aria-activedescendant");
			setExpanded(false);
		}

		function choose(value) {
			const text = String(value || "").trim();
			if (!text) return;
			input.value = text;
			close();
			input.focus();
			if (typeof form.requestSubmit === "function") form.requestSubmit();
			else form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		}

		function renderMessage(iconName, text, spinning) {
			container.replaceChildren();
			const row = document.createElement("div");
			row.className = "suggestion-message";
			if (spinning) {
				const spinner = document.createElement("span");
				spinner.className = "suggestion-spinner";
				spinner.setAttribute("aria-hidden", "true");
				row.append(spinner);
			} else {
				const icon = document.createElement("span");
				icon.className = "material-icons-round suggestion-icon";
				icon.setAttribute("aria-hidden", "true");
				icon.textContent = iconName;
				row.append(icon);
			}
			const label = document.createElement("span");
			label.textContent = text;
			row.append(label);
			container.append(row);
		}

		function renderSuggestions(query, suggestions) {
			items = suggestions.slice(0, MAX_ITEMS);
			activeIndex = -1;
			input.removeAttribute("aria-activedescendant");
			container.replaceChildren();
			if (!items.length) {
				renderMessage("search", "No suggestions from DuckDuckGo", false);
				setExpanded(true);
				return;
			}
			const list = document.createElement("div");
			list.className = "suggestion-list";
			list.setAttribute("role", "presentation");
			items.forEach((suggestion, index) => {
				const button = document.createElement("button");
				button.type = "button";
				button.className = "suggestion-item";
				button.id = `${listId}-item-${index}`;
				button.setAttribute("role", "option");
				button.setAttribute("aria-selected", "false");
				button.tabIndex = -1;

				const icon = document.createElement("span");
				icon.className = "material-icons-round suggestion-icon";
				icon.setAttribute("aria-hidden", "true");
				icon.textContent = "search";

				const label = document.createElement("span");
				label.className = "suggestion-text";
				label.append(highlightText(suggestion, query));

				const arrow = document.createElement("span");
				arrow.className = "material-icons-round suggestion-arrow";
				arrow.setAttribute("aria-hidden", "true");
				arrow.textContent = "north_west";

				button.append(icon, label, arrow);
				button.addEventListener("pointerenter", (event) => {
					if (event.pointerType !== "mouse") return;
					activeIndex = index;
					updateActive();
				});
				button.addEventListener("pointerdown", (event) => {
					// Keep focus in the input for mouse clicks only; touch needs the default tap.
					if (event.pointerType === "mouse") event.preventDefault();
				});
				button.addEventListener("click", () => choose(suggestion));
				list.append(button);
			});
			container.append(list);
			setExpanded(true);
		}

		function shouldSuggest(value) {
			const text = value.trim();
			if (!text) return false;
			if (text.length > 160) return false;
			if (isProbablyUrl(text)) return false;
			return true;
		}

		async function fetchSuggestions(query) {
			if (requestController) requestController.abort();
			requestController = new AbortController();
			const controller = requestController;
			const cacheKey = query.toLowerCase();
			const cached = suggestionCache.get(cacheKey);
			if (cached && Date.now() - cached.at < SUGGEST_CACHE_MS) {
				if (input.value.trim() === query) renderSuggestions(query, cached.list);
				return;
			}
			renderMessage("search", "Searching DuckDuckGo…", true);
			setExpanded(true);
			try {
				const response = await fetch(`/api/suggest?q=${encodeURIComponent(query)}`, {
					signal: controller.signal,
					headers: { Accept: "application/json" },
				});
				if (!response.ok) throw new Error(`HTTP ${response.status}`);
				const data = await response.json();
				if (controller.signal.aborted) return;
				if (input.value.trim() !== query) return;
				const list = Array.isArray(data.suggestions) ? data.suggestions : [];
				if (suggestionCache.size > 200) suggestionCache.clear();
				suggestionCache.set(cacheKey, { at: Date.now(), list });
				renderSuggestions(query, list);
			} catch (err) {
				if (err && err.name === "AbortError") return;
				if (input.value.trim() !== query) return;
				// Keep the start page clean when the API is unavailable (for example a static preview).
				close();
			}
		}

		input.addEventListener("input", () => {
			window.clearTimeout(debounceTimer);
			const value = input.value;
			const query = value.trim();
			if (!shouldSuggest(value)) {
				if (requestController) requestController.abort();
				lastQuery = "";
				close();
				return;
			}
			if (query === lastQuery && open) return;
			lastQuery = query;
			debounceTimer = window.setTimeout(() => fetchSuggestions(query), DEBOUNCE_MS);
		});

		input.addEventListener("focus", () => {
			const query = input.value.trim();
			if (items.length && query === lastQuery && shouldSuggest(input.value)) {
				setExpanded(true);
			} else if (shouldSuggest(input.value) && query && query !== lastQuery) {
				lastQuery = query;
				fetchSuggestions(query);
			}
		});

		input.addEventListener("keydown", (event) => {
			if (!open && event.key === "ArrowDown" && shouldSuggest(input.value)) {
				const query = input.value.trim();
				if (items.length && query === lastQuery) {
					setExpanded(true);
					activeIndex = 0;
					updateActive();
					event.preventDefault();
				}
				return;
			}
			if (!open) return;
			if (event.key === "ArrowDown") {
				event.preventDefault();
				if (!items.length) return;
				activeIndex = (activeIndex + 1) % items.length;
				updateActive();
			} else if (event.key === "ArrowUp") {
				event.preventDefault();
				if (!items.length) return;
				activeIndex = activeIndex <= 0 ? items.length - 1 : activeIndex - 1;
				updateActive();
			} else if (event.key === "Enter") {
				if (activeIndex >= 0 && items[activeIndex]) {
					event.preventDefault();
					choose(items[activeIndex]);
				} else {
					close();
				}
			} else if (event.key === "Escape") {
				close();
				event.preventDefault();
			} else if (event.key === "Tab") {
				close();
			}
		});

		form.addEventListener("submit", () => close());

		document.addEventListener("pointerdown", (event) => {
			if (!open) return;
			if (event.target === input || container.contains(event.target)) return;
			close();
		});

		window.addEventListener("resize", () => {
			if (open) fitContainer();
		});
		if (window.visualViewport) {
			// The mobile keyboard shrinks the visual viewport, not the layout viewport.
			window.visualViewport.addEventListener("resize", () => {
				if (open) fitContainer();
			});
		}

		return { close };
	}

	function profileAppearance(status) {
		const profile = String(status.profile || "direct");
		const transport = String(status.transport || "direct");
		const active = Boolean(status.ready);
		const isVpn = transport === "wireguard" || profile === "warp" || profile === "mullvad";
		const isSocks = transport === "socks5";
		return {
			icon: isVpn ? "vpn_lock" : isSocks ? "swap_horiz" : "public",
			chipIcon: isVpn ? "vpn_lock" : isSocks ? "swap_horiz" : "public",
			chipText: isVpn ? `${status.label || "VPN"} active` : isSocks ? "SOCKS5 egress" : "Direct egress",
			badge: active ? (isVpn ? "VPN active" : isSocks ? "Proxy active" : "Active") : "Offline",
			chipHidden: false,
		};
	}

	function renderEgress(status) {
		Object.assign(egressState, status || {}, { loaded: true });
		const look = profileAppearance(egressState);

		const chip = document.getElementById("egress-chip");
		const chipIcon = document.getElementById("egress-chip-icon");
		const chipText = document.getElementById("egress-chip-text");
		if (chip) {
			chip.hidden = look.chipHidden;
			chip.dataset.profile = egressState.profile || "direct";
			chip.title = `${egressState.label || "Network"} — open network settings`;
		}
		if (chipIcon) chipIcon.textContent = look.chipIcon;
		if (chipText) chipText.textContent = look.chipText;

		const name = document.getElementById("vpn-name");
		const detail = document.getElementById("vpn-detail");
		const icon = document.getElementById("vpn-icon");
		const badge = document.getElementById("vpn-badge");
		const endpoint = document.getElementById("vpn-endpoint");
		if (name) name.textContent = egressState.label || "Direct egress";
		if (detail) {
			detail.textContent =
				egressState.detail ||
				(isVpnLike(egressState)
					? "Proxy traffic and DuckDuckGo suggestions exit through this VPN profile."
					: "Proxy traffic and DuckDuckGo suggestions use the container network directly.");
		}
		if (icon) icon.textContent = look.icon;
		if (badge) {
			badge.hidden = false;
			badge.textContent = look.badge;
			badge.dataset.variant = isVpnLike(egressState) ? "vpn" : "direct";
		}
		if (endpoint) {
			const bits = [];
			if (egressState.socks5) bits.push(`Local SOCKS5 ${egressState.socks5}`);
			if (egressState.endpoint) bits.push(`Tunnel endpoint ${egressState.endpoint}`);
			endpoint.hidden = bits.length === 0;
			endpoint.textContent = bits.join(" · ");
		}
		renderVpnControls();
	}

	function isVpnLike(status) {
		return (
			status.transport === "wireguard" ||
			status.profile === "warp" ||
			status.profile === "mullvad"
		);
	}

	function readSavedVpn() {
		try {
			const config = localStorage.getItem(VPN_STORAGE_KEY) || "";
			if (!config.trim()) return null;
			return {
				config,
				name: localStorage.getItem(VPN_NAME_KEY) || "",
			};
		} catch {
			return null;
		}
	}

	function setVpnStatus(message, kind) {
		const status = document.getElementById("vpn-form-status");
		if (!status) return;
		status.textContent = message || "";
		if (kind) status.dataset.kind = kind;
		else delete status.dataset.kind;
	}

	function setVpnBusy(busy) {
		const apply = document.getElementById("vpn-apply");
		const disconnect = document.getElementById("vpn-disconnect");
		const fileInput = document.getElementById("vpn-config-file");
		const nameInput = document.getElementById("vpn-config-name");
		const remember = document.getElementById("vpn-config-remember");
		if (apply) apply.disabled = busy;
		if (disconnect) disconnect.disabled = busy;
		if (fileInput) fileInput.disabled = busy;
		if (nameInput) nameInput.disabled = busy;
		if (remember) remember.disabled = busy;
		const disclosure = document.getElementById("vpn-disclosure");
		if (disclosure) disclosure.dataset.busy = busy ? "true" : "false";
	}

	function renderVpnControls() {
		const active = Boolean(egressState.custom);
		const disconnect = document.getElementById("vpn-disconnect");
		if (disconnect) disconnect.hidden = !active;
		const hint = document.getElementById("vpn-disclosure-hint");
		if (hint) {
			hint.textContent = active
				? `${egressState.label || "Custom VPN"} connected — tap to change`
				: "Add a WireGuard config";
		}
		if (egressState.loaded && !active && !savedVpnPromptShown && readSavedVpn()) {
			savedVpnPromptShown = true;
			setVpnStatus("Saved VPN config found. Press Connect to use it.", "info");
		}
	}

	function restoreSavedVpn() {
		const input = document.getElementById("vpn-config-input");
		const nameInput = document.getElementById("vpn-config-name");
		const remember = document.getElementById("vpn-config-remember");
		const saved = readSavedVpn();
		if (!saved) return;
		if (input && !input.value) input.value = saved.config;
		if (nameInput && !nameInput.value) nameInput.value = saved.name;
		if (remember) remember.checked = true;
	}

	function rememberVpn(config, name, enabled) {
		try {
			if (enabled) {
				localStorage.setItem(VPN_STORAGE_KEY, config);
				localStorage.setItem(VPN_NAME_KEY, name || "");
			} else {
				localStorage.removeItem(VPN_STORAGE_KEY);
				localStorage.removeItem(VPN_NAME_KEY);
			}
		} catch {}
	}

	function wireVpnForm() {
		const apply = document.getElementById("vpn-apply");
		const disconnect = document.getElementById("vpn-disconnect");
		const input = document.getElementById("vpn-config-input");
		const nameInput = document.getElementById("vpn-config-name");
		const remember = document.getElementById("vpn-config-remember");
		const fileInput = document.getElementById("vpn-config-file");
		const fileLabel = document.getElementById("vpn-file-label");
		if (!apply || !input) return;

		restoreSavedVpn();

		if (fileInput) {
			fileInput.addEventListener("change", async () => {
				const file = fileInput.files && fileInput.files[0];
				if (!file) return;
				if (file.size > 20000) {
					setVpnStatus("That file is too large. WireGuard configs are only a few kilobytes.", "error");
					fileInput.value = "";
					return;
				}
				try {
					const text = await file.text();
					input.value = text.trim();
					if (nameInput && !nameInput.value.trim()) {
						nameInput.value = file.name.replace(/\.(conf|txt)$/i, "").slice(0, 40);
					}
					if (fileLabel) fileLabel.textContent = file.name;
					setVpnStatus("Config loaded from file. Press Connect to use it.", "info");
				} catch {
					setVpnStatus("Could not read that file.", "error");
				}
				fileInput.value = "";
			});
		}

		apply.addEventListener("click", async () => {
			const config = input.value.trim();
			if (!config) {
				setVpnStatus("Paste a WireGuard config first, or choose a .conf file.", "error");
				input.focus();
				return;
			}
			if (!/\[Interface\]/i.test(config) || !/\[Peer\]/i.test(config)) {
				setVpnStatus("This does not look like a WireGuard config. It needs [Interface] and [Peer] sections.", "error");
				return;
			}
			if (!/(^|\n)\s*Endpoint\s*=/i.test(config)) {
				setVpnStatus("The config needs a Peer Endpoint line, for example Endpoint = vpn.example.com:51820.", "error");
				return;
			}
			const name = nameInput ? nameInput.value.trim() : "";
			setVpnBusy(true);
			setVpnStatus("Connecting your VPN… This can take a few seconds.", "info");
			try {
				const response = await fetch("/api/vpn", {
					method: "POST",
					headers: { "Content-Type": "application/json", Accept: "application/json" },
					body: JSON.stringify({ config, name }),
				});
				let data = null;
				try {
					data = await response.json();
				} catch {}
				if (!response.ok) {
					if (response.status === 404 || response.status === 405) {
						throw new Error("VPN setup is not available on this server.");
					}
					throw new Error(data?.error || `Could not connect VPN (HTTP ${response.status}).`);
				}
				const savedEnabled = remember ? remember.checked : false;
				rememberVpn(config, name, savedEnabled);
				savedVpnPromptShown = true;
				await refreshEgress();
				setVpnStatus(`Connected to ${data?.egress?.label || egressState.label || "your VPN"}.`, "success");
			} catch (err) {
				setVpnStatus(err?.message || "Could not connect VPN.", "error");
			} finally {
				setVpnBusy(false);
			}
		});

		if (disconnect) {
			disconnect.addEventListener("click", async () => {
				setVpnBusy(true);
				setVpnStatus("Disconnecting VPN…", "info");
				try {
					const response = await fetch("/api/vpn", { method: "DELETE", headers: { Accept: "application/json" } });
					let data = null;
					try {
						data = await response.json();
					} catch {}
					if (!response.ok) {
						throw new Error(data?.error || `Could not disconnect VPN (HTTP ${response.status}).`);
					}
					await refreshEgress();
					setVpnStatus("Disconnected. Traffic now uses the server default.", "success");
				} catch (err) {
					setVpnStatus(err?.message || "Could not disconnect VPN.", "error");
				} finally {
					setVpnBusy(false);
				}
			});
		}
	}

	let egressController = null;
	async function refreshEgress() {
		if (egressController) egressController.abort();
		egressController = new AbortController();
		const controller = egressController;
		try {
			const response = await fetch("/api/egress", {
				signal: controller.signal,
				cache: "no-store",
				headers: { Accept: "application/json" },
			});
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			const data = await response.json();
			if (controller.signal.aborted) return;
			renderEgress(data);
		} catch (err) {
			if (err && err.name === "AbortError") return;
			const badge = document.getElementById("vpn-badge");
			if (badge) {
				badge.hidden = false;
				badge.textContent = "Unavailable";
				badge.dataset.variant = "direct";
			}
			const detail = document.getElementById("vpn-detail");
			if (detail) detail.textContent = "Could not read the server egress status.";
		}
	}

	function wireSheetSwipe() {
		const panel = document.getElementById("settings-panel");
		if (!panel) return;
		let startY = 0;
		let startTime = 0;
		let dragging = false;
		let delta = 0;

		const onStart = (event) => {
			if (!window.matchMedia("(max-width: 700px)").matches) return;
			if (!event.target.closest(".panel-grip, .panel-header")) return;
			if (event.target.closest("button, a, input, select, textarea")) return;
			dragging = true;
			startY = event.touches[0].clientY;
			startTime = Date.now();
			delta = 0;
			panel.classList.add("swiping");
			panel.style.transition = "none";
		};

		const onMove = (event) => {
			if (!dragging) return;
			delta = Math.max(0, event.touches[0].clientY - startY);
			panel.style.transform = `translateY(${delta}px)`;
			if (delta > 6) event.preventDefault();
		};

		const onEnd = () => {
			if (!dragging) return;
			dragging = false;
			panel.classList.remove("swiping");
			panel.style.transition = "";
			panel.style.transform = "";
			if (delta > 90 || (delta > 40 && Date.now() - startTime < 250)) {
				const closeButton = document.getElementById("settings-close");
				if (closeButton) closeButton.click();
			}
		};

		panel.addEventListener("touchstart", onStart, { passive: true });
		panel.addEventListener("touchmove", onMove, { passive: false });
		panel.addEventListener("touchend", onEnd);
		panel.addEventListener("touchcancel", onEnd);
	}

	function init() {
		createSuggestionController({
			input: document.getElementById("start-address"),
			form: document.getElementById("start-form"),
			container: document.getElementById("start-suggestions"),
		});
		createSuggestionController({
			input: document.getElementById("sj-address"),
			form: document.getElementById("sj-form"),
			container: document.getElementById("browser-suggestions"),
		});

		const egressChip = document.getElementById("egress-chip");
		const settingsButton = document.getElementById("settings-button");
		if (egressChip) {
			egressChip.addEventListener("click", () => {
				if (settingsButton) settingsButton.click();
				refreshEgress();
			});
		}
		if (settingsButton) {
			settingsButton.addEventListener("click", () => {
				refreshEgress();
			});
		}
		wireVpnForm();
		wireSheetSwipe();
		refreshEgress();
		window.setInterval(() => {
			if (!document.hidden) refreshEgress();
		}, 60000);
	}

	if (document.readyState === "loading") {
		document.addEventListener("DOMContentLoaded", init);
	} else {
		init();
	}
})();
