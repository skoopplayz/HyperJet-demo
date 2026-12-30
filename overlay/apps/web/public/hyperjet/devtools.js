"use strict";

// HyperJet v2 in-page DevTools drawer (Shadow DOM, isolated from page CSS).
//
// Open with F12 or Ctrl+Shift+I. Tabs:
//   Console  - evaluate JavaScript in the shell context and see captured errors
//   Elements - read-only DOM tree of the active context (shell or proxied frame)
//   Network  - requests reported by the service worker (path, cache, timing)
//   Rewrite  - before/after of the last worker-rewritten script
//   Storage  - Scramjet cookies (from IndexedDB `$scramjet`) and local/session storage
//   Perf     - navigation timing, resource count, frame stats, memory

(function () {
	const CONFIG = window.HYPERJET_CONFIG || {};
	const MAX_NETWORK = 150;
	const MAX_CONSOLE = 200;
	const MAX_PERF_FETCHES = 200;

	const iframe = document.getElementById("sj-frame");
	const address = document.getElementById("sj-address");
	const sessionShell = document.getElementById("session-shell");

	const state = {
		open: false,
		tab: "console",
		context: "frame",
		height: 320,
		network: [],
		fetchSamples: [],
		consoleLines: [],
		rewrite: null,
		nodeMap: new WeakMap(),
		nodeList: [],
		selectedNodeId: 0,
		nextNodeId: 1,
		renderQueued: false,
		ctrlChannel: null,
	};

	let host = null;
	let shadow = null;
	let els = {};
	let dragged = null;
	let swallowClick = false;

	function cfgPath(prefix, fallback) {
		const value = prefix || "";
		return value.length > 0 ? value : fallback;
	}

	function proxyPrefix() {
		return (CONFIG.proxy && CONFIG.proxy.prefix) || "/scramjet/";
	}

	function decodeProxied(href) {
		const prefix = proxyPrefix();
		const own = location.origin + prefix;
		if (!href || !href.startsWith(own)) return "";
		const rest = href.slice(own.length).split("#")[0];
		try {
			const decoded = decodeURIComponent(rest);
			return decoded;
		} catch {
			return rest;
		}
	}

	/* ---------- Shadow DOM setup ---------- */

	const STYLE = [
		":host{all:initial}",
		".hjdt-root{position:fixed;inset:auto 0 0 0;z-index:2147483647;display:flex;flex-direction:column;",
		"font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;font-size:12px;line-height:1.45;",
		"color:#e6edf3;background:#0d1117;border-top:1px solid #30363d;box-shadow:0 -8px 24px rgba(0,0,0,.45);",
		"box-sizing:border-box;contain:layout style paint;user-select:text}",
		".hjdt-root *{box-sizing:border-box}",
		".hjdt-bar{display:flex;align-items:center;gap:4px;padding:6px 8px;background:#161b22;border-bottom:1px solid #30363d;flex:0 0 auto;cursor:ns-resize;flex-wrap:nowrap;overflow:hidden}",
		".hjdt-brand{display:flex;align-items:center;gap:6px;padding-right:8px;margin-right:4px;border-right:1px solid #30363d;color:#79c0ff;font-weight:700;white-space:nowrap}",
		".hjdt-brand svg{width:16px;height:16px;fill:#79c0ff;flex:0 0 auto}",
		".hjdt-tab{appearance:none;border:0;background:transparent;color:#8b949e;font:inherit;padding:4px 9px;border-radius:6px;cursor:pointer;white-space:nowrap}",
		".hjdt-tab:hover{color:#e6edf3;background:#21262d}",
		".hjdt-tab[aria-selected='true']{color:#0d1117;background:#79c0ff;font-weight:700}",
		".hjdt-spacer{flex:1 1 auto}",
		".hjdt-tool{appearance:none;border:1px solid #30363d;background:#21262d;color:#e6edf3;font:inherit;padding:3px 9px;border-radius:6px;cursor:pointer;white-space:nowrap}",
		".hjdt-tool:hover{background:#30363d}",
		".hjdt-tool[aria-pressed='true']{background:#1f6feb;border-color:#1f6feb}",
		".hjdt-close{appearance:none;border:0;background:transparent;color:#8b949e;font-size:16px;line-height:1;padding:2px 7px;border-radius:6px;cursor:pointer}",
		".hjdt-close:hover{color:#fff;background:#f85149}",
		".hjdt-panel{flex:1 1 auto;overflow:auto;min-height:0;padding:8px 10px;background:#0d1117}",
		".hjdt-panel[hidden]{display:none}",
		".hjdt-row{display:flex;gap:8px;padding:2px 4px;border-radius:4px;white-space:pre-wrap;word-break:break-word}",
		".hjdt-row:hover{background:#161b22}",
		".hjdt-tag{flex:0 0 auto;color:#79c0ff}",
		".hjdt-muted{color:#8b949e}",
		".hjdt-ok{color:#3fb950}",
		".hjdt-warn{color:#d29922}",
		".hjdt-err{color:#f85149}",
		".hjdt-accent{color:#79c0ff}",
		".hjdt-prompt{display:flex;gap:6px;align-items:flex-start;padding:4px}",
		".hjdt-prompt-input,.hjdt-input,.hjdt-select{flex:1 1 auto;min-width:0;background:#161b22;color:#e6edf3;border:1px solid #30363d;border-radius:6px;padding:5px 8px;font:inherit;outline:none}",
		".hjdt-prompt-input:focus,.hjdt-input:focus,.hjdt-select:focus{border-color:#1f6feb}",
		".hjdt-select{flex:0 0 auto;max-width:220px}",
		".hjdt-out{white-space:pre-wrap;word-break:break-word;padding:2px 4px;color:#e6edf3}",
		".hjdt-table{width:100%;border-collapse:collapse;table-layout:fixed}",
		".hjdt-table th{text-align:left;color:#8b949e;font-weight:600;padding:4px 6px;border-bottom:1px solid #30363d;position:sticky;top:0;background:#0d1117}",
		".hjdt-table td{padding:3px 6px;border-bottom:1px solid #161b22;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
		".hjdt-table tr:hover td{background:#161b22;cursor:default}",
		".hjdt-url{width:42%}",
		".hjdt-num{width:64px;text-align:right}",
		".hjdt-tree{display:flex;flex-direction:column}",
		".hjdt-node{padding:1px 4px;border-radius:4px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
		".hjdt-node:hover{background:#161b22}",
		".hjdt-node[aria-selected='true']{background:#1f6feb;color:#fff}",
		".hjdt-node .hjdt-tag{color:#7ee787}",
		".hjdt-node .hjdt-attr{color:#79c0ff}",
		".hjdt-node .hjdt-val{color:#a5d6ff}",
		".hjdt-node .hjdt-text{color:#e6edf3}",
		".hjdt-node[aria-selected='true'] .hjdt-tag,.hjdt-node[aria-selected='true'] .hjdt-attr,.hjdt-node[aria-selected='true'] .hjdt-val,.hjdt-node[aria-selected='true'] .hjdt-text{color:#fff}",
		".hjdt-split{display:flex;gap:8px;height:100%;min-height:0}",
		".hjdt-tree-pane{flex:1 1 55%;overflow:auto;border:1px solid #30363d;border-radius:6px;padding:4px;background:#010409}",
		".hjdt-inspect-pane{flex:1 1 45%;overflow:auto;border:1px solid #30363d;border-radius:6px;padding:8px;background:#010409;display:flex;flex-direction:column;gap:6px}",
		".hjdt-kv{display:grid;grid-template-columns:minmax(70px,auto) 1fr;gap:2px 10px}",
		".hjdt-kv dt{color:#8b949e}",
		".hjdt-kv dd{margin:0;word-break:break-word}",
		".hjdt-section-title{color:#8b949e;text-transform:uppercase;font-size:10px;letter-spacing:.06em;margin:6px 0 2px}",
		".hjdt-rewrite{display:grid;grid-template-columns:1fr 1fr;gap:8px;min-height:0}",
		".hjdt-code{margin:0;padding:8px;border:1px solid #30363d;border-radius:6px;background:#010409;overflow:auto;white-space:pre;font:inherit;max-height:100%}",
		".hjdt-actions{display:flex;gap:6px;flex-wrap:wrap;margin:4px 0}",
		".hjdt-resizer{position:absolute;left:0;right:0;top:-3px;height:6px;cursor:ns-resize}",
	].join("");

	const ICON =
		'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 3 6.5v11L12 22l9-4.5v-11L12 2Zm0 2.2 6.5 3.2L12 10.6 5.5 7.4 12 4.2ZM5 9.2l6 3v8.1l-6-3V9.2Zm8 11.1v-8.1l6-3v8.1l-6 3Z"/></svg>';

	const TABS = [
		["console", "Console"],
		["elements", "Elements"],
		["network", "Network"],
		["rewrite", "Rewrite"],
		["storage", "Storage"],
		["perf", "Perf"],
	];

	function build() {
		if (host) return;
		host = document.createElement("div");
		host.id = "hyperjet-devtools";
		shadow = host.attachShadow({ mode: "open" });
		const style = document.createElement("style");
		style.textContent = STYLE;
		const root = document.createElement("div");
		root.className = "hjdt-root";
		root.style.height = state.height + "px";
		root.hidden = true;
		root.innerHTML =
			'<div class="hjdt-resizer" id="resizer"></div>' +
			'<div class="hjdt-bar">' +
			'<span class="hjdt-brand">' +
			ICON +
			"HyperJet DevTools</span>" +
			TABS.map(([id, label]) => '<button type="button" class="hjdt-tab" role="tab" data-tab="' + id + '">' + label + "</button>").join("") +
			'<span class="hjdt-spacer"></span>' +
			'<button type="button" class="hjdt-tool" id="context" title="Switch the inspected context">ctx: frame</button>' +
			'<button type="button" class="hjdt-tool" id="clear" title="Clear this panel">Clear</button>' +
			'<button type="button" class="hjdt-close" id="close" aria-label="Close DevTools">×</button>' +
			"</div>" +
			'<div class="hjdt-panel" id="panel-console" role="tabpanel"></div>' +
			'<div class="hjdt-panel" id="panel-elements" role="tabpanel" hidden></div>' +
			'<div class="hjdt-panel" id="panel-network" role="tabpanel" hidden></div>' +
			'<div class="hjdt-panel" id="panel-rewrite" role="tabpanel" hidden></div>' +
			'<div class="hjdt-panel" id="panel-storage" role="tabpanel" hidden></div>' +
			'<div class="hjdt-panel" id="panel-perf" role="tabpanel" hidden></div>';
		shadow.append(style, root);
		document.documentElement.appendChild(host);

		els = {
			root,
			resizer: shadow.getElementById("resizer"),
			context: shadow.getElementById("context"),
			clear: shadow.getElementById("clear"),
			close: shadow.getElementById("close"),
			tabs: [...shadow.querySelectorAll(".hjdt-tab")],
			panels: {},
		};
		for (const [id] of TABS) els.panels[id] = shadow.getElementById("panel-" + id);

		root.addEventListener("click", (event) => event.stopPropagation());
		root.addEventListener("keydown", (event) => event.stopPropagation());
		for (const tab of els.tabs) {
			tab.addEventListener("click", () => switchTab(tab.dataset.tab));
		}
		els.close.addEventListener("click", () => close());
		els.context.addEventListener("click", () => toggleContext());
		els.clear.addEventListener("click", () => clearPanel());
		els.resizer.addEventListener("mousedown", startDrag);
		els.root.addEventListener("mousemove", (event) => event.stopPropagation());
		els.root.addEventListener("mousedown", (event) => event.stopPropagation());
		els.root.addEventListener("wheel", (event) => event.stopPropagation(), { passive: true });

		buildConsole();
		buildElements();
		buildNetwork();
		buildRewrite();
		buildStorage();
		buildPerf();
	}

	/* ---------- Shared DOM helpers ---------- */

	function el(tag, className, text) {
		const node = document.createElement(tag);
		if (className) node.className = className;
		if (text !== undefined) node.textContent = String(text);
		return node;
	}

	function formatTime(ts) {
		const d = new Date(ts || Date.now());
		const pad = (n, w = 2) => String(n).padStart(w, "0");
		return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds()) + "." + pad(d.getMilliseconds(), 3);
	}

	function formatBytes(n) {
		if (n == null) return "";
		if (n < 1024) return n + " B";
		if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
		return (n / 1024 / 1024).toFixed(2) + " MB";
	}

	function formatMs(ms) {
		if (ms == null) return "";
		return ms < 1000 ? Math.round(ms) + " ms" : (ms / 1000).toFixed(2) + " s";
	}

	function shortUrl(url) {
		if (!url) return "";
		try {
			const u = new URL(url);
			return u.host + (u.pathname === "/" ? "" : u.pathname);
		} catch {
			return url;
		}
	}

	function clearChildren(node) {
		while (node && node.firstChild) node.removeChild(node.firstChild);
	}

	/* ---------- Context and tabs ---------- */

	function frameWindow() {
		try {
			return iframe && iframe.contentWindow ? iframe.contentWindow : null;
		} catch {
			return null;
		}
	}

	function frameDocument() {
		try {
			return iframe && iframe.contentDocument ? iframe.contentDocument : null;
		} catch {
			return null;
		}
	}

	function targetWindow() {
		return state.context === "shell" ? window : frameWindow() || window;
	}

	function targetDocument() {
		return state.context === "shell" ? document : frameDocument() || document;
	}

	function targetLabel() {
		if (state.context === "shell") return "HyperJet shell";
		const win = frameWindow();
		try {
			const raw = win ? win.location.href : "";
			const decoded = decodeProxied(raw);
			return decoded ? shortUrl(decoded) : "proxied frame";
		} catch {
			return "proxied frame";
		}
	}

	function toggleContext() {
		state.context = state.context === "shell" ? "frame" : "shell";
		els.context.textContent = "ctx: " + state.context;
		renderActiveTab();
	}

	function switchTab(tab) {
		state.tab = tab;
		for (const button of els.tabs) button.setAttribute("aria-selected", button.dataset.tab === tab ? "true" : "false");
		for (const [id] of TABS) els.panels[id].hidden = id !== tab;
		renderActiveTab();
	}

	function renderActiveTab() {
		if (state.tab === "console") renderConsole();
		else if (state.tab === "elements") renderElements();
		else if (state.tab === "network") renderNetwork();
		else if (state.tab === "rewrite") renderRewrite();
		else if (state.tab === "storage") renderStorage();
		else if (state.tab === "perf") renderPerf();
	}

	function clearPanel() {
		if (state.tab === "console") state.consoleLines = [];
		else if (state.tab === "network") {
			state.network = [];
			state.fetchSamples = [];
		} else if (state.tab === "rewrite") state.rewrite = null;
		renderActiveTab();
	}

	/* ---------- Console ---------- */

	function buildConsole() {
		const panel = els.panels.console;
		clearChildren(panel);
		const out = el("div", "hjdt-console-out");
		const prompt = el("div", "hjdt-prompt");
		const input = el("input", "hjdt-prompt-input");
		input.type = "text";
		input.placeholder = "Run JavaScript in the selected context; Up/Down history, Enter to run";
		input.spellcheck = false;
		input.autocomplete = "off";
		prompt.append(el("span", "hjdt-tag", ">"), input);
		panel.append(out, prompt);
		els.consoleOut = out;
		els.consoleInput = input;

		const history = [];
		let historyIndex = -1;
		input.addEventListener("keydown", (event) => {
			if (event.key === "Enter") {
				event.preventDefault();
				const code = input.value.trim();
				if (!code) return;
				history.push(code);
				historyIndex = history.length;
				input.value = "";
				runConsole(code);
				renderConsole();
				input.focus();
			} else if (event.key === "ArrowUp") {
				event.preventDefault();
				if (!history.length) return;
				historyIndex = Math.max(0, historyIndex - 1);
				input.value = history[historyIndex];
			} else if (event.key === "ArrowDown") {
				event.preventDefault();
				if (!history.length) return;
				historyIndex = Math.min(history.length, historyIndex + 1);
				input.value = history[historyIndex] || "";
			}
		});

		// Requests sent from the proxy frame's unpatched fetch are clear-text.
		window.addEventListener("message", (event) => {
			const data = event.data;
			if (!data || data.hyperjet !== "fetch-sample") return;
			state.fetchSamples.push({ method: data.method, url: data.url, status: data.status, ms: data.ms, ts: data.ts, kind: data.kind });
			if (state.fetchSamples.length > MAX_PERF_FETCHES) state.fetchSamples.shift();
			if (state.open && state.tab === "network") queueRender();
			else if (state.open && state.tab === "perf") queueRender();
		});

		window.addEventListener("error", (event) => {
			pushConsole("err", "Uncaught " + (event.message || "error"), event.filename ? event.filename + ":" + event.lineno : "");
		});
		window.addEventListener("unhandledrejection", (event) => {
			const reason = event.reason;
			const text = reason && reason.stack ? reason.stack : String(reason);
			pushConsole("err", "Unhandled rejection", text);
		});
	}

	function pushConsole(kind, text, detail) {
		state.consoleLines.push({ kind, text, detail: detail || "", ts: Date.now() });
		if (state.consoleLines.length > MAX_CONSOLE) state.consoleLines.shift();
		if (state.open && state.tab === "console") queueRender();
	}

	function formatValue(value) {
		if (typeof value === "string") return value;
		try {
			if (value instanceof Error) return value.stack || value.message;
			if (typeof value === "function") return value.toString();
			if (value instanceof Node) return "<" + value.nodeName.toLowerCase() + ">";
			const json = JSON.stringify(value);
			return json === undefined ? String(value) : json;
		} catch {
			return String(value);
		}
	}

	function runConsole(code) {
		const win = targetWindow();
		const label = state.context === "shell" ? "shell" : targetLabel();
		pushConsole("in", code, "in " + label);
		try {
			const fn = new win.Function("return (" + code + ")");
			const result = fn();
			let shown;
			try {
				shown = targetWindow().JSON ? JSON.stringify(result, null, 2) : String(result);
			} catch {
				shown = String(result);
			}
			pushConsole("ok", shown === undefined ? "undefined" : shown);
		} catch (err) {
			try {
				new win.Function(code)();
				pushConsole("ok", "undefined");
			} catch (err2) {
				pushConsole("err", String((err2 && err2.stack) || err2 || err));
			}
		}
	}

	function renderConsole() {
		const out = els.consoleOut;
		if (!out) return;
		clearChildren(out);
		for (const line of state.consoleLines) {
			const row = el("div", "hjdt-row");
			const mark = line.kind === "in" ? ">" : line.kind === "err" ? "×" : line.kind === "warn" ? "!" : "‹";
			const tag = el("span", "hjdt-tag " + (line.kind === "err" ? "hjdt-err" : line.kind === "in" ? "hjdt-accent" : "hjdt-ok"), mark);
			const body = el("span", line.kind === "err" ? "hjdt-err" : "", line.text);
			row.append(tag, body);
			if (line.detail) {
				const detail = el("span", "hjdt-muted", " " + line.detail);
				row.appendChild(detail);
			}
			out.appendChild(row);
		}
		if (!state.consoleLines.length) out.appendChild(el("div", "hjdt-muted", "Console output appears here. Type a JavaScript expression and press Enter."));
		out.scrollTop = out.scrollHeight;
	}

	/* ---------- Elements ---------- */

	function buildElements() {
		const panel = els.panels.elements;
		clearChildren(panel);
		const split = el("div", "hjdt-split");
		const tree = el("div", "hjdt-tree-pane");
		const inspect = el("div", "hjdt-inspect-pane");
		split.append(tree, inspect);
		panel.appendChild(split);
		els.elemTree = tree;
		els.elemInspect = inspect;
	}

	function nodeId(node) {
		if (!state.nodeMap.has(node)) {
			const id = state.nextNodeId++;
			state.nodeMap.set(node, id);
			state.nodeList[id] = node;
		}
		return state.nodeMap.get(node);
	}

	function renderElements() {
		const tree = els.elemTree;
		const inspect = els.elemInspect;
		if (!tree || !inspect) return;
		clearChildren(tree);
		clearChildren(inspect);
		state.nodeMap = new WeakMap();
		state.nodeList = [];
		state.nextNodeId = 1;
		const doc = targetDocument();
		const rootNode = doc.documentElement;
		if (!rootNode) {
			inspect.appendChild(el("div", "hjdt-muted", "The selected context has no document."));
			return;
		}
		const walk = (node, depth) => {
			if (state.nodeList.length > 1200) return;
			const id = nodeId(node);
			if (node.nodeType === Node.TEXT_NODE) {
				const text = (node.textContent || "").replace(/\s+/g, " ").trim();
				if (!text) return;
				const row = el("div", "hjdt-node");
				row.style.paddingLeft = 6 + depth * 12 + "px";
				row.setAttribute("role", "treeitem");
				row.dataset.nodeId = String(id);
				row.append(el("span", "hjdt-text", '"' + (text.length > 100 ? text.slice(0, 100) + "…" : text) + '"'));
				tree.appendChild(row);
				return;
			}
			if (node.nodeType !== Node.ELEMENT_NODE) return;
			const row = el("div", "hjdt-node");
			row.style.paddingLeft = 6 + depth * 12 + "px";
			row.setAttribute("role", "treeitem");
			row.dataset.nodeId = String(id);
			row.appendChild(el("span", "hjdt-tag", "<" + node.tagName.toLowerCase()));
			for (const attr of node.attributes) {
				row.appendChild(el("span", "hjdt-attr", " " + attr.name));
				if (attr.value !== "") {
					const value = attr.value.length > 60 ? attr.value.slice(0, 60) + "…" : attr.value;
					row.append(el("span", "hjdt-val", '="' + value + '"'));
				}
			}
			row.appendChild(el("span", "hjdt-tag", ">"));
			tree.appendChild(row);
			const isCollapsed = ["script", "style", "svg", "head", "iframe"].includes(node.tagName.toLowerCase()) || depth > 14;
			if (!isCollapsed) {
				for (const child of node.childNodes) walk(child, depth + 1);
			}
		};
		walk(rootNode, 0);
		tree.addEventListener("click", onTreeClick);

		state.selectedNodeId = nodeId(rootNode);
		highlightNode(state.selectedNodeId);
		inspectNode(state.selectedNodeId);
	}

	function onTreeClick(event) {
		const row = event.target && event.target.closest ? event.target.closest(".hjdt-node") : null;
		if (!row) return;
		const id = Number(row.dataset.nodeId);
		state.selectedNodeId = id;
		highlightNode(id);
		inspectNode(id);
	}

	function highlightNode(id) {
		if (!els.elemTree) return;
		for (const row of els.elemTree.querySelectorAll(".hjdt-node")) {
			row.setAttribute("aria-selected", row.dataset.nodeId === String(id) ? "true" : "false");
			if (row.dataset.nodeId === String(id) && row.scrollIntoView) {
				try {
					row.scrollIntoView({ block: "nearest" });
				} catch {}
			}
		}
	}

	function inspectNode(id) {
		const inspect = els.elemInspect;
		if (!inspect) return;
		const node = state.nodeList[id];
		clearChildren(inspect);
		if (!node) {
			inspect.appendChild(el("p", "hjdt-muted", "Select a node to inspect its children, attributes, and text."));
			return;
		}
		if (node.nodeType === Node.TEXT_NODE) {
			inspect.appendChild(el("p", "hjdt-tag", "#text"));
			inspect.appendChild(el("p", "hjdt-out", node.textContent || ""));
			return;
		}
		const header = el("div", "hjdt-row");
		header.appendChild(el("span", "hjdt-tag", "<" + node.tagName.toLowerCase() + ">"));
		if (node.id) header.appendChild(el("span", "hjdt-accent", "#" + node.id));
		inspect.appendChild(header);

		const attrs = [...node.attributes];
		if (attrs.length) {
			inspect.appendChild(el("div", "hjdt-section-title", "Attributes"));
			const dl = el("dl", "hjdt-kv");
			for (const attr of attrs) {
				dl.append(el("dt", "", attr.name), el("dd", "", attr.value));
			}
			inspect.appendChild(dl);
		}

		const children = [...node.childNodes];
		if (children.length) {
			inspect.appendChild(el("div", "hjdt-section-title", "Children (" + children.length + ")"));
			for (const child of children.slice(0, 40)) {
				if (child.nodeType === Node.ELEMENT_NODE) {
					const btn = el("button", "hjdt-tool", "<" + child.tagName.toLowerCase() + ">");
					btn.type = "button";
					btn.addEventListener("click", () => {
						state.selectedNodeId = nodeId(child);
						highlightNode(state.selectedNodeId);
						inspectNode(state.selectedNodeId);
					});
					inspect.appendChild(btn);
				} else if (child.nodeType === Node.TEXT_NODE) {
					const text = (child.textContent || "").trim();
					if (text) inspect.appendChild(el("div", "hjdt-muted", '"' + (text.length > 80 ? text.slice(0, 80) + "…" : text) + '"'));
				}
			}
		}

		const selected = el("button", "hjdt-tool", "Show in Elements");
		selected.type = "button";
		selected.addEventListener("click", () => {
			highlightNode(id);
		});
		inspect.appendChild(selected);
	}

	/* ---------- Network ---------- */

	function buildNetwork() {
		const panel = els.panels.network;
		clearChildren(panel);
		const row = el("div", "hjdt-row");
		const filter = el("input", "hjdt-input");
		filter.placeholder = "Filter by URL or host";
		filter.spellcheck = false;
		filter.addEventListener("input", () => {
			state.networkFilter = filter.value;
			renderNetwork();
		});
		row.append(el("span", "hjdt-muted", "Filter"), filter);
		panel.append(row, el("div", "hjdt-network-table"));
		els.netFilter = filter;
		els.netTable = panel.querySelector(".hjdt-network-table");
		state.networkFilter = "";

		if ("BroadcastChannel" in window) {
			try {
				state.ctrlChannel = new BroadcastChannel("hyperjet-devtools");
				state.ctrlChannel.addEventListener("message", (event) => {
					const data = event.data;
					if (!data || data.devEmit === false) return;
					onSwEvent(data);
				});
			} catch {}
		}
	}

	function onSwEvent(data) {
		if (!data || typeof data !== "object") return;
		if (data.type === "network") {
			state.network.push(data);
			if (state.network.length > MAX_NETWORK) state.network.shift();
			if (state.open && state.tab === "network") queueRender();
			else if (state.open && state.tab === "perf") queueRender();
		} else if (data.type === "rewrite") {
			state.rewrite = data;
			if (state.open && state.tab === "rewrite") queueRender();
		}
	}

	function queueRender() {
		if (state.renderQueued) return;
		state.renderQueued = true;
		requestAnimationFrame(() => {
			state.renderQueued = false;
			if (!state.open) return;
			renderActiveTab();
		});
	}

	function networkRows() {
		const filter = (state.networkFilter || "").toLowerCase();
		return state.network.filter((entry) => {
			if (!filter) return true;
			return (entry.url || "").toLowerCase().includes(filter) || (entry.target || "").toLowerCase().includes(filter);
		});
	}

	function renderNetwork() {
		const table = els.netTable;
		if (!table) return;
		clearChildren(table);
		const rows = networkRows();
		if (!rows.length) {
			table.appendChild(el("p", "hjdt-muted", "No requests reported yet. Network rows come from the service worker (BroadcastChannel hyperjet-devtools)."));
			return;
		}
		const header = el("div", "hjdt-row");
		header.append(
			el("span", "hjdt-tag hjdt-num", "Time"),
			el("span", "hjdt-tag hjdt-num", "Status"),
			el("span", "hjdt-tag", "Path"),
			el("span", "hjdt-tag hjdt-url", "URL"),
			el("span", "hjdt-tag hjdt-num", "Tier"),
			el("span", "hjdt-tag hjdt-num", "Time")
		);
		table.appendChild(header);
		for (const entry of rows.slice().reverse()) {
			const row = el("div", "hjdt-row");
			const statusClass = entry.status >= 400 || entry.error ? "hjdt-err" : entry.status >= 300 ? "hjdt-warn" : "hjdt-ok";
			row.title = (entry.target || entry.url || "") + (entry.error ? "\n" + entry.error : "");
			row.append(
				el("span", "hjdt-muted hjdt-num", formatTime(entry.ts)),
				el("span", "hjdt-num " + statusClass, entry.status || "ERR"),
				el("span", "hjdt-accent", entry.path || ""),
				el("span", "hjdt-url", shortUrl(entry.target || entry.url)),
				el("span", "hjdt-muted hjdt-num", "T" + (entry.tier || 1)),
				el("span", "hjdt-muted hjdt-num", formatMs(entry.ms))
			);
			table.appendChild(row);
		}
	}

	/* ---------- Rewrite ---------- */

	function buildRewrite() {
		const panel = els.panels.rewrite;
		clearChildren(panel);
		panel.appendChild(el("p", "hjdt-muted", "Worker rewrite telemetry appears here after a proxied script is rewritten."));
	}

	function renderRewrite() {
		const panel = els.panels.rewrite;
		if (!panel) return;
		clearChildren(panel);
		if (!state.rewrite) {
			panel.appendChild(el("p", "hjdt-muted", "No rewrites yet. This tab shows raw and rewritten JavaScript for fingerprinted scripts processed by the worker pool."));
			return;
		}
		const rw = state.rewrite;
		const meta = el("div", "hjdt-row");
		meta.append(
			el("span", "hjdt-tag", shortUrl(rw.url)),
			el("span", "hjdt-muted", formatBytes(rw.bytes)),
			el("span", "hjdt-muted", formatMs(rw.ms))
		);
		panel.appendChild(meta);
		const grid = el("div", "hjdt-rewrite");
		const raw = el("pre", "hjdt-code", rw.raw || "");
		const rewritten = el("pre", "hjdt-code", rw.rewritten || "");
		grid.append(raw, rewritten);
		panel.appendChild(grid);
	}

	/* ---------- Storage ---------- */

	function buildStorage() {
		const panel = els.panels.storage;
		clearChildren(panel);
		const actions = el("div", "hjdt-actions");
		for (const [id, label] of [
			["cookies", "Refresh cookies"],
			["local", "Local storage"],
			["session", "Session storage"],
		]) {
			const btn = el("button", "hjdt-tool", label);
			btn.type = "button";
			btn.dataset.action = id;
			btn.addEventListener("click", () => renderStorage());
			actions.appendChild(btn);
		}
		panel.append(actions, el("div", "hjdt-storage-body"));
		els.storageBody = panel.querySelector(".hjdt-storage-body");
	}

	function readScramjetCookies() {
		return new Promise((resolve) => {
			let done = false;
			const finish = (value) => {
				if (done) return;
				done = true;
				resolve(value || []);
			};
			const timer = setTimeout(() => finish([]), 1200);
			try {
				const open = indexedDB.open("$scramjet", 1);
				open.onerror = () => finish([]);
				open.onupgradeneeded = () => {};
				open.onsuccess = () => {
					clearTimeout(timer);
					try {
						const db = open.result;
						if (!db.objectStoreNames.contains("cookies")) {
							db.close();
							finish([]);
							return;
						}
						const request = db.transaction("cookies", "readonly").objectStore("cookies").get("cookies");
						request.onsuccess = () => {
							db.close();
							let cookies = request.result;
							if (typeof cookies === "string") {
								try {
									cookies = JSON.parse(cookies);
								} catch {
									cookies = [];
								}
							}
							finish(Array.isArray(cookies) ? cookies : []);
						};
						request.onerror = () => {
							db.close();
							finish([]);
						};
					} catch {
						finish([]);
					}
				};
			} catch {
				finish([]);
			}
		});
	}

	async function renderStorage() {
		const body = els.storageBody;
		if (!body) return;
		clearChildren(body);
		const win = targetWindow();
		const headers = el("div", "");
		headers.style.display = "grid";
		headers.style.gridTemplateColumns = "1fr 1fr";
		headers.style.gap = "8px";
		body.appendChild(headers);

		const cookiePane = el("div", "");
		cookiePane.appendChild(el("div", "hjdt-section-title", "Cookies (proxied jar)"));
		headers.appendChild(cookiePane);
		const webPane = el("div", "");
		webPane.appendChild(el("div", "hjdt-section-title", "Web Storage (" + (state.context === "shell" ? "shell" : targetLabel()) + ")"));
		headers.appendChild(webPane);

		try {
			const cookies = await readScramjetCookies();
			clearChildren(cookiePane);
			cookiePane.appendChild(el("div", "hjdt-section-title", "Cookies (proxied jar) · " + cookies.length));
			if (!cookies.length) cookiePane.appendChild(el("p", "hjdt-muted", "No cookies stored yet."));
			for (const cookie of cookies.slice(0, 200)) {
				const row = el("div", "hjdt-row");
				row.append(
					el("span", "hjdt-accent", cookie[1] || cookie.name || ""),
					el("span", "hjdt-muted", cookie[0] || cookie.domain || ""),
					el("span", "", String(cookie[2] ?? cookie.value ?? ""))
				);
				cookiePane.appendChild(row);
			}
		} catch {
			cookiePane.appendChild(el("p", "hjdt-muted", "Could not read the cookie jar."));
		}

		for (const [title, store] of [
			["localStorage", () => win.localStorage],
			["sessionStorage", () => win.sessionStorage],
		]) {
			try {
				const storage = store();
				const keys = [];
				for (let i = 0; i < storage.length; i++) keys.push(storage.key(i));
				webPane.appendChild(el("div", "hjdt-section-title", title + " · " + keys.length));
				if (!keys.length) webPane.appendChild(el("p", "hjdt-muted", "Empty."));
				for (const key of keys.slice(0, 100)) {
					const value = storage.getItem(key);
					const row = el("div", "hjdt-row");
					row.append(el("span", "hjdt-accent", key), el("span", "", value && value.length > 300 ? value.slice(0, 300) + "…" : value));
					webPane.appendChild(row);
				}
			} catch {
				webPane.appendChild(el("p", "hjdt-muted", title + " is blocked in this context."));
			}
		}
	}

	/* ---------- Perf ---------- */

	function buildPerf() {
		const panel = els.panels.perf;
		clearChildren(panel);
		panel.appendChild(el("div", "hjdt-perf-body"));
		els.perfBody = panel.querySelector(".hjdt-perf-body");
	}

	function renderPerf() {
		const body = els.perfBody;
		if (!body) return;
		clearChildren(body);
		const win = targetWindow();
		const doc = targetDocument();
		let timing = null;
		try {
			timing = win.performance.getEntriesByType("navigation")[0] || null;
		} catch {}
		const resources = [];
		try {
			for (const entry of win.performance.getEntriesByType("resource")) resources.push(entry);
		} catch {}

		const kv = el("dl", "hjdt-kv");
		const add = (k, v) => kv.append(el("dt", "", k), el("dd", "", v));
		const nav = timing ? timing.toJSON() : null;
		add("Context", state.context === "shell" ? "HyperJet shell" : targetLabel());
		if (nav) {
			add("TTFB", formatMs(nav.responseStart));
			add("DOM interactive", formatMs(nav.domInteractive));
			add("Load event", formatMs(nav.loadEventEnd || nav.loadEventStart));
			add("Transfer", formatBytes(nav.transferSize));
			add("Decoded", formatBytes(nav.decodedBodySize));
		} else {
			add("Navigation timing", "not available");
		}
		add("Resources", String(resources.length));
		let slowest = null;
		for (const entry of resources) {
			if (!slowest || entry.duration > slowest.duration) slowest = entry;
		}
		if (slowest) add("Slowest resource", shortUrl(slowest.name) + " · " + formatMs(slowest.duration));
		try {
			const mem = win.performance.memory;
			if (mem) add("JS heap", formatBytes(mem.usedJSHeapSize) + " / " + formatBytes(mem.jsHeapSizeLimit));
		} catch {}
		let frames = 0;
		try {
			frames = doc.querySelectorAll("iframe").length;
		} catch {}
		add("Frames in document", String(frames));
		add("Proxy egress", CONFIG.egress && CONFIG.egress.manual ? CONFIG.egress.manual : CONFIG.egress ? "pool" : "none");
		body.appendChild(kv);

		const recent = state.fetchSamples.slice(-20).reverse();
		body.appendChild(el("div", "hjdt-section-title", "Patched fetch calls (frame to shell)"));
		if (!recent.length) body.appendChild(el("p", "hjdt-muted", "No fetch calls reported from the proxied frame yet."));
		for (const sample of recent) {
			const row = el("div", "hjdt-row");
			row.append(
				el("span", "hjdt-muted hjdt-num", sample.status || "ERR"),
				el("span", "hjdt-accent", sample.method || "GET"),
				el("span", "hjdt-url", shortUrl(sample.url)),
				el("span", "hjdt-muted hjdt-num", formatMs(sample.ms))
			);
			body.appendChild(row);
		}
	}

	/* ---------- Resize and window ---------- */

	function startDrag(event) {
		event.preventDefault();
		dragged = { startY: event.clientY, startHeight: state.height };
		document.addEventListener("mousemove", onDrag);
		document.addEventListener("mouseup", stopDrag, { once: true });
	}

	function onDrag(event) {
		if (!dragged) return;
		state.height = Math.min(window.innerHeight - 80, Math.max(140, dragged.startHeight + (dragged.startY - event.clientY)));
		els.root.style.height = state.height + "px";
	}

	function stopDrag() {
		dragged = null;
		document.removeEventListener("mousemove", onDrag);
	}

	function open(tab) {
		build();
		state.open = true;
		els.root.hidden = false;
		document.documentElement.style.setProperty("--hyperjet-devtools-height", state.height + "px");
		if (tab && TABS.some(([id]) => id === tab)) state.tab = tab;
		els.context.textContent = "ctx: " + state.context;
		switchTab(state.tab);
		if (state.tab === "console" && els.consoleInput) {
			setTimeout(() => els.consoleInput.focus(), 0);
		}
	}

	function close() {
		if (!host) return;
		state.open = false;
		els.root.hidden = true;
		document.documentElement.style.removeProperty("--hyperjet-devtools-height");
	}

	function toggle(tab) {
		if (state.open && (!tab || tab === state.tab)) close();
		else open(tab || state.tab);
	}

	document.addEventListener("keydown", (event) => {
		if (event.key === "F12" || (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === "i")) {
			event.preventDefault();
			toggle();
		}
	}, true);

	window.HyperJetDevTools = {
		open,
		close,
		toggle,
		isOpen: () => state.open,
		switchTab,
		showNetwork: () => open("network"),
		showRewrite: () => open("rewrite"),
	};
})();
