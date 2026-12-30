"use strict";

// HyperJet v2 extension manager (direct uploads only: .zip, .crx, or a folder).
//
// Extensions are unpacked in the browser, checked for a manifest.json, and
// stored in IndexedDB (`hyperjet-v2` / `extensions`). Content scripts and CSS
// run in the proxied page inside the shell frame after each navigation. MV3
// APIs that extensions commonly call are shimmed on the proxied window:
// chrome.storage.local, chrome.runtime.sendMessage, chrome.runtime.onMessage,
// chrome.tabs and chrome.storage.onChanged. The shims are backed by IndexedDB.
//
// DOM helpers here validate attributes before injecting nodes: event handler
// attributes (on*) and javascript: URLs are rejected.

(function () {
	const DB_NAME = "hyperjet-v2";
	const STORE = "extensions";
	const STORAGE_STORE = "extStorage";
	const MAX_FILES = 2000;
	const MAX_TOTAL_BYTES = 40 * 1024 * 1024;
	const DEFAULT_MATCH = "<all_urls>";
	const iframe = document.getElementById("sj-frame");
	const hookedWindows = new WeakMap();
	let dbPromise = null;
	let cache = [];
	let statusNode = null;

	function openDb() {
		if (dbPromise) return dbPromise;
		dbPromise = new Promise((resolve, reject) => {
			if (!self.indexedDB) {
				reject(new Error("IndexedDB is not available"));
				return;
			}
			const request = indexedDB.open(DB_NAME, 2);
			request.onupgradeneeded = () => {
				const db = request.result;
				if (!db.objectStoreNames.contains("domainTiers")) db.createObjectStore("domainTiers");
				if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "id" });
				if (!db.objectStoreNames.contains(STORAGE_STORE)) db.createObjectStore(STORAGE_STORE);
			};
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error || new Error("IndexedDB open failed"));
		});
		return dbPromise;
	}

	async function tx(store, mode, fn) {
		const db = await openDb();
		return new Promise((resolve, reject) => {
			const transaction = db.transaction(store, mode);
			const request = fn(transaction.objectStore(store));
			transaction.oncomplete = () => resolve(request ? request.result : undefined);
			transaction.onerror = () => reject(transaction.error || new Error("IndexedDB transaction failed"));
			transaction.onabort = () => reject(transaction.error || new Error("IndexedDB transaction aborted"));
		});
	}

	/* ---------- ZIP and CRX unpacking ---------- */

	function readU16(view, offset) {
		return view.getUint16(offset, true);
	}

	function readU32(view, offset) {
		return view.getUint32(offset, true);
	}

	function stripCrxHeader(buffer) {
		const view = new DataView(buffer);
		if (view.byteLength < 16 || readU32(view, 0) !== 0x34327243) return buffer;
		const version = readU32(view, 4);
		if (version === 3) {
			return buffer.slice(12 + readU32(view, 8));
		}
		if (version === 2) {
			return buffer.slice(16 + readU32(view, 8) + readU32(view, 12));
		}
		throw new Error("Unsupported CRX version");
	}

	async function inflateRaw(bytes) {
		if (typeof DecompressionStream !== "function") {
			throw new Error("This browser cannot decompress ZIP entries (DecompressionStream is missing)");
		}
		const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
		return new Uint8Array(await new Response(stream).arrayBuffer());
	}

	async function unzip(input) {
		const buffer = stripCrxHeader(input);
		const view = new DataView(buffer);
		const bytes = new Uint8Array(buffer);
		let eocd = -1;
		for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65558); i--) {
			if (view.getUint32(i, true) === 0x06054b50) {
				eocd = i;
				break;
			}
		}
		if (eocd < 0) throw new Error("Not a valid ZIP or CRX archive");
		const count = readU16(view, eocd + 10);
		let offset = readU32(view, eocd + 16);
		const files = {};
		let total = 0;

		for (let n = 0; n < count; n++) {
			if (readU32(view, offset, true) !== 0x02014b50) throw new Error("Damaged ZIP central directory");
			const method = readU16(view, offset + 10);
			const compressed = readU32(view, offset + 20);
			const nameLength = readU16(view, offset + 28);
			const extraLength = readU16(view, offset + 30);
			const commentLength = readU16(view, offset + 32);
			const localOffset = readU32(view, offset + 42);
			const name = new TextDecoder().decode(bytes.slice(offset + 46, offset + 46 + nameLength));
			offset += 46 + nameLength + extraLength + commentLength;
			if (name.endsWith("/")) continue;
			if (Object.keys(files).length >= MAX_FILES) throw new Error("Archive has too many files");

			const localName = readU16(view, localOffset + 26);
			const localExtra = readU16(view, localOffset + 28);
			const dataStart = localOffset + 30 + localName + localExtra;
			const raw = bytes.slice(dataStart, dataStart + compressed);
			let data;
			if (method === 0) data = raw;
			else if (method === 8) data = await inflateRaw(raw);
			else throw new Error("Unsupported ZIP compression method " + method);
			total += data.length;
			if (total > MAX_TOTAL_BYTES) throw new Error("Archive is too large");
			files[name.replace(/^\/+/, "")] = data;
		}
		return files;
	}

	function filesFromFolder(fileList) {
		const files = {};
		let total = 0;
		for (const file of fileList) {
			const parts = (file.webkitRelativePath || file.name).split("/");
			parts.shift();
			const path = parts.join("/") || file.name;
			if (!path || path.endsWith("/")) continue;
			if (Object.keys(files).length >= MAX_FILES) throw new Error("Folder has too many files");
			total += file.size;
			if (total > MAX_TOTAL_BYTES) throw new Error("Folder is too large");
			files[path] = null;
			files[path] = file;
		}
		return files;
	}

	async function toBytes(value) {
		if (value instanceof Uint8Array) return value;
		if (value && typeof value.arrayBuffer === "function") return new Uint8Array(await value.arrayBuffer());
		return new Uint8Array(0);
	}

	/* ---------- Manifest and storage ---------- */

	function parseManifest(files) {
		const raw = files["manifest.json"];
		if (!raw) {
			const nested = Object.keys(files).find((name) => name.endsWith("/manifest.json") && name.split("/").length === 2);
			if (!nested) throw new Error("No manifest.json at the root of the upload");
			throw new Error("Put manifest.json at the root of the archive (found " + nested + ")");
		}
		const text = new TextDecoder().decode(raw);
		let manifest;
		try {
			manifest = JSON.parse(text);
		} catch {
			throw new Error("manifest.json is not valid JSON");
		}
		if (!manifest || typeof manifest !== "object") throw new Error("manifest.json must be a JSON object");
		if (!manifest.name || !manifest.version) throw new Error("manifest.json needs a name and a version");
		const mv = Number(manifest.manifest_version || 2);
		const scripts = [];
		for (const entry of Array.isArray(manifest.content_scripts) ? manifest.content_scripts : []) {
			scripts.push({
				matches: Array.isArray(entry.matches) && entry.matches.length ? entry.matches.map(String) : [DEFAULT_MATCH],
				exclude: Array.isArray(entry.exclude_matches) ? entry.exclude_matches.map(String) : [],
				js: Array.isArray(entry.js) ? entry.js.map(String) : [],
				css: Array.isArray(entry.css) ? entry.css.map(String) : [],
				runAt: entry.run_at || "document_idle",
			});
		}
		return {
			name: String(manifest.name).slice(0, 80),
			version: String(manifest.version).slice(0, 32),
			description: String(manifest.description || "").slice(0, 240),
			manifestVersion: mv,
			permissions: Array.isArray(manifest.permissions) ? manifest.permissions.map(String).slice(0, 40) : [],
			scripts,
		};
	}

	function makeId(meta) {
		const base = (meta.name + "@" + meta.version).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
		return "ext-" + (base || "unnamed") + "-" + Date.now().toString(36);
	}

	async function installFiles(inputFiles, sourceName) {
		const raw = {};
		for (const [path, value] of Object.entries(inputFiles)) {
			raw[path] = value instanceof Uint8Array ? value : await toBytes(value);
		}
		const meta = parseManifest(raw);
		const record = {
			id: makeId(meta),
			name: meta.name,
			version: meta.version,
			description: meta.description,
			manifestVersion: meta.manifestVersion,
			permissions: meta.permissions,
			scripts: meta.scripts,
			source: sourceName || "upload",
			enabled: true,
			installedAt: Date.now(),
			files: raw,
		};
		await tx(STORE, "readwrite", (store) => store.put(record));
		await refresh();
		return record;
	}

	async function list() {
		const all = await tx(STORE, "readonly", (store) => store.getAll());
		return (all || []).sort((a, b) => a.installedAt - b.installedAt);
	}

	async function remove(id) {
		await tx(STORE, "readwrite", (store) => store.delete(id));
		await refresh();
	}

	async function setEnabled(id, enabled) {
		const record = await tx(STORE, "readonly", (store) => store.get(id));
		if (!record) return;
		record.enabled = !!enabled;
		await tx(STORE, "readwrite", (store) => store.put(record));
		await refresh();
	}

	/* ---------- Match patterns and DOM-safe helpers ---------- */

	function compilePattern(pattern) {
		if (pattern === "<all_urls>") return /^https?:\/\//;
		const match = /^(\*|https?|file):\/\/([^/]*)(\/.*)$/.exec(pattern);
		if (!match) return null;
		const esc = (value) => value.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
		const scheme = match[1] === "*" ? "https?" : esc(match[1]);
		let host = match[2];
		if (host === "*") host = "[^/]+";
		else if (host.startsWith("*.")) host = "(?:[^/]+\\.)?" + esc(host.slice(2));
		else host = esc(host);
		return new RegExp("^" + scheme + "://" + host + esc(match[3]) + "$");
	}

	function matchesUrl(url, include, exclude) {
		const test = (list) =>
			list.some((pattern) => {
				const regex = compilePattern(pattern);
				return regex ? regex.test(url) : false;
			});
		if (exclude.length && test(exclude)) return false;
		return test(include);
	}

	const SAFE_ATTR = /^(data-|aria-|class$|id$|title$|role$|hidden$|tabindex$|dir$|lang$|style$|for$|name$|type$|value$|href$|src$|alt$|placeholder$|width$|height$)/i;

	/** Return true when an attribute may be set on an injected node. */
	function isSafeAttribute(name, value) {
		if (!SAFE_ATTR.test(name)) return false;
		if (/^on/i.test(name)) return false;
		if (/^(href|src)$/i.test(name) && /^\s*javascript:/i.test(String(value))) return false;
		return true;
	}

	/** Create an element with only validated attributes (VDOM-safe injection). */
	function createNode(doc, tag, attrs, text) {
		const node = doc.createElement(String(tag).toLowerCase());
		for (const [name, value] of Object.entries(attrs || {})) {
			if (isSafeAttribute(name, value)) node.setAttribute(name, String(value));
		}
		if (text !== undefined) node.textContent = String(text);
		return node;
	}

	/* ---------- MV3 shims bounded to IndexedDB ---------- */

	function storageKey(extId, key) {
		return extId + ":" + key;
	}

	async function storageGet(extId, keys) {
		const all = (await tx(STORAGE_STORE, "readonly", (store) => store.getAllKeys())) || [];
		const prefix = extId + ":";
		const out = {};
		const wanted = keys == null ? null : Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : Object.keys(keys);
		for (const rawKey of all) {
			if (typeof rawKey !== "string" || !rawKey.startsWith(prefix)) continue;
			const key = rawKey.slice(prefix.length);
			if (wanted && !wanted.includes(key)) continue;
			out[key] = await tx(STORAGE_STORE, "readonly", (store) => store.get(rawKey));
		}
		if (wanted) {
			for (const key of wanted) {
				if (!(key in out) && keys && typeof keys === "object" && !Array.isArray(keys)) out[key] = keys[key];
			}
		}
		return out;
	}

	async function storageSet(extId, items) {
		const changes = {};
		for (const [key, value] of Object.entries(items || {})) {
			await tx(STORAGE_STORE, "readwrite", (store) => store.put(value, storageKey(extId, key)));
			changes[key] = { newValue: value };
		}
		return changes;
	}

	async function storageRemove(extId, keys) {
		const list = Array.isArray(keys) ? keys : [keys];
		const changes = {};
		for (const key of list) {
			const full = storageKey(extId, key);
			const previous = await tx(STORAGE_STORE, "readonly", (store) => store.get(full));
			await tx(STORAGE_STORE, "readwrite", (store) => store.delete(full));
			changes[key] = { oldValue: previous };
		}
		return changes;
	}

	function buildShim(win, record) {
		const changeListeners = new Set();
		const messageListeners = new Set();
		const fireChange = (changes, area) => {
			for (const listener of changeListeners) {
				try {
					listener(changes, area);
				} catch {}
			}
		};
		const maybeCallback = (promise, callback) => {
			if (typeof callback === "function") {
				promise.then((value) => callback(value), () => callback(undefined));
				return undefined;
			}
			return promise;
		};
		const local = {
			get: (keys, callback) => maybeCallback(storageGet(record.id, keys), callback),
			set: (items, callback) => {
				const promise = storageSet(record.id, items).then((changes) => {
					fireChange(changes, "local");
					return undefined;
				});
				return maybeCallback(promise, callback);
			},
			remove: (keys, callback) => {
				const promise = storageRemove(record.id, keys).then((changes) => {
					fireChange(changes, "local");
					return undefined;
				});
				return maybeCallback(promise, callback);
			},
			clear: (callback) => {
				const promise = (async () => {
					const all = (await tx(STORAGE_STORE, "readonly", (store) => store.getAllKeys())) || [];
					const changes = {};
					for (const rawKey of all) {
						if (typeof rawKey === "string" && rawKey.startsWith(record.id + ":")) {
							changes[rawKey.slice(record.id.length + 1)] = {};
							await tx(STORAGE_STORE, "readwrite", (store) => store.delete(rawKey));
						}
					}
					fireChange(changes, "local");
				})();
				return maybeCallback(promise, callback);
			},
		};
		const chrome = {
			storage: {
				local,
				onChanged: {
					addListener: (fn) => changeListeners.add(fn),
					removeListener: (fn) => changeListeners.delete(fn),
				},
			},
			runtime: {
				id: record.id,
				getManifest: () => ({
					name: record.name,
					version: record.version,
					manifest_version: record.manifestVersion,
					permissions: record.permissions,
				}),
				sendMessage: (message, callback) => {
					for (const listener of messageListeners) {
						try {
							listener(message, { id: record.id }, () => {});
						} catch {}
					}
					if (typeof callback === "function") callback(undefined);
				},
				onMessage: {
					addListener: (fn) => messageListeners.add(fn),
					removeListener: (fn) => messageListeners.delete(fn),
				},
				getURL: (path) => "/hyperjet/ext/" + record.id + "/" + String(path || "").replace(/^\/+/, ""),
			},
			tabs: {
				query: (_query, callback) => {
					const tab = { id: 1, windowId: 1, active: true, url: win.location.href };
					if (typeof callback === "function") callback([tab]);
					return Promise.resolve([tab]);
				},
				create: (options, callback) => {
					const url = typeof options === "string" ? options : options && options.url;
					if (url) window.open(url, "_blank", "noopener");
					const tab = { id: 2, windowId: 1, active: true, url };
					if (typeof callback === "function") callback(tab);
					return Promise.resolve(tab);
				},
				sendMessage: (_tabId, message, callback) => chrome.runtime.sendMessage(message, callback),
			},
		};
		try {
			Object.defineProperty(win, "chrome", { value: chrome, configurable: true, writable: true });
		} catch {}
		return chrome;
	}

	/* ---------- Content script injection ---------- */

	function injectInto(doc, win, url) {
		if (!doc || !win || !/^https?:/i.test(String(url || ""))) return;
		if (hookedWindows.has(win)) return;
		hookedWindows.set(win, true);
		for (const record of cache) {
			if (!record.enabled) continue;
			const scripts = record.scripts || [];
			let shimmed = false;
			for (const entry of scripts) {
				if (!matchesUrl(url, entry.matches, entry.exclude)) continue;
				if (!shimmed) {
					buildShim(win, record);
					shimmed = true;
				}
				for (const cssPath of entry.css) {
					const bytes = record.files[cssPath];
					if (!bytes) continue;
					const style = createNode(doc, "style", { "data-hj-ext": record.id });
					style.textContent = new TextDecoder().decode(bytes);
					(doc.head || doc.documentElement).appendChild(style);
				}
				for (const jsPath of entry.js) {
					const bytes = record.files[jsPath];
					if (!bytes) continue;
					const code = new TextDecoder().decode(bytes);
					const element = doc.createElement("script");
					element.setAttribute("data-hj-ext", record.id);
					element.textContent = "(function(){\ntry{\n" + code + "\n}catch(err){console.error('[hyperjet ext " + record.id + "]', err);}\n})();";
					(doc.head || doc.documentElement).appendChild(element);
					element.remove();
				}
			}
		}
	}

	function runInFrame() {
		if (!iframe || !cache.length) return;
		let doc;
		let win;
		try {
			doc = iframe.contentDocument;
			win = iframe.contentWindow;
		} catch {
			return;
		}
		if (!doc || !win) return;
		let url = "";
		try {
			const raw = win.location.href;
			const prefix = (window.HYPERJET_CONFIG && HYPERJET_CONFIG.proxy && HYPERJET_CONFIG.proxy.prefix) || "/scramjet/";
			if (raw.startsWith(location.origin + prefix)) {
				url = decodeURIComponent(raw.slice((location.origin + prefix).length)).split("?")[0];
				// Scramjet encodes URLs; decode the codec too when available.
				try {
					url = new URL(url).href;
				} catch {
					const match = url.match(/^(https?:\/\/[^\s]+)/);
					if (match) url = match[1];
				}
			}
		} catch {}
		if (!url) return;
		try {
			injectInto(doc, win, url);
		} catch (err) {
			console.warn("[hyperjet] extension injection failed:", err);
		}
	}

	/* ---------- Settings UI ---------- */

	function setStatus(text, isError) {
		if (!statusNode) return;
		statusNode.textContent = text || "";
		statusNode.dataset.error = isError ? "true" : "false";
	}

	function formatBytes(n) {
		if (!n) return "0 B";
		if (n < 1024) return n + " B";
		if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
		return (n / 1024 / 1024).toFixed(2) + " MB";
	}

	function renderList(container) {
		container.textContent = "";
		if (!cache.length) {
			const empty = document.createElement("p");
			empty.className = "settings-note";
			empty.textContent = "No extensions yet. Drop a .zip or .crx file above, or pick an unpacked folder.";
			container.appendChild(empty);
			return;
		}
		for (const record of cache) {
			const item = document.createElement("div");
			item.className = "hj-ext-item";
			const info = document.createElement("div");
			info.className = "hj-ext-info";
			const title = document.createElement("p");
			title.className = "hj-ext-name";
			title.textContent = record.name + " " + record.version;
			const detail = document.createElement("p");
			detail.className = "settings-note";
			const size = Object.values(record.files || {}).reduce((sum, bytes) => sum + (bytes ? bytes.length : 0), 0);
			const scriptCount = (record.scripts || []).length;
			detail.textContent =
				(record.description || "No description") +
				" · MV" + record.manifestVersion +
				" · " + scriptCount + " content script" + (scriptCount === 1 ? "" : "s") +
				" · " + formatBytes(size);
			info.append(title, detail);

			const actions = document.createElement("div");
			actions.className = "hj-ext-actions";
			const toggleLabel = document.createElement("label");
			toggleLabel.className = "check-row hj-ext-toggle";
			const toggle = document.createElement("input");
			toggle.type = "checkbox";
			toggle.checked = !!record.enabled;
			toggle.setAttribute("aria-label", "Enable " + record.name);
			toggle.addEventListener("change", async () => {
				await setEnabled(record.id, toggle.checked);
				setStatus(record.name + (toggle.checked ? " enabled" : " disabled"));
			});
			const toggleText = document.createElement("span");
			toggleText.textContent = "Enabled";
			toggleLabel.append(toggle, toggleText);

			const removeButton = document.createElement("button");
			removeButton.type = "button";
			removeButton.className = "panel-button";
			removeButton.textContent = "Remove";
			removeButton.addEventListener("click", async () => {
				await remove(record.id);
				setStatus(record.name + " removed");
			});
			actions.append(toggleLabel, removeButton);
			item.append(info, actions);
			container.appendChild(item);
		}
	}

	async function refresh() {
		try {
			cache = await list();
		} catch {
			cache = [];
		}
		const container = document.getElementById("hj-ext-list");
		if (container) renderList(container);
		runInFrame();
	}

	async function handleArchive(file) {
		try {
			setStatus("Unpacking " + file.name + "…");
			const files = await unzip(await file.arrayBuffer());
			const record = await installFiles(files, file.name);
			setStatus("Installed " + record.name + " " + record.version);
		} catch (err) {
			setStatus("Could not install " + file.name + ": " + (err.message || err), true);
		}
	}

	async function handleFolder(fileList) {
		try {
			if (!fileList || !fileList.length) return;
			setStatus("Reading folder…");
			const files = filesFromFolder(fileList);
			const record = await installFiles(files, "folder");
			setStatus("Installed " + record.name + " " + record.version);
		} catch (err) {
			setStatus("Could not install the folder: " + (err.message || err), true);
		}
	}

	function buildSection() {
		const panel = document.getElementById("settings-panel");
		if (!panel || document.getElementById("hj-ext-section")) return;
		const section = document.createElement("section");
		section.className = "settings-section";
		section.id = "hj-ext-section";
		section.innerHTML =
			'<h3><span class="material-icons-round" aria-hidden="true">extension</span>Extensions</h3>' +
			'<div id="hj-ext-drop" class="hj-ext-drop" tabindex="0" role="button" aria-label="Upload an extension">' +
			'<span class="material-icons-round" aria-hidden="true">upload_file</span>' +
			"<p><strong>Drop a .zip or .crx file here</strong></p>" +
			'<p class="settings-note">Manifest V2 or V3 extensions with a root manifest.json. Files stay in this browser.</p>' +
			"</div>" +
			'<div class="button-row hj-ext-buttons">' +
			'<label class="panel-button primary" for="hj-ext-file"><span class="material-icons-round" aria-hidden="true">inventory_2</span>Choose .zip or .crx</label>' +
			'<input id="hj-ext-file" class="hj-sr-only" type="file" accept=".zip,.crx,application/zip,application/x-chrome-extension" />' +
			'<label class="panel-button tonal" for="hj-ext-folder"><span class="material-icons-round" aria-hidden="true">folder_open</span>Unpacked folder</label>' +
			'<input id="hj-ext-folder" class="hj-sr-only" type="file" webkitdirectory multiple />' +
			"</div>" +
			'<p id="hj-ext-status" class="form-status" role="status"></p>' +
			'<div id="hj-ext-list" class="hj-ext-list"></div>' +
			'<p class="settings-note">Content scripts run in the proxied page with chrome.storage.local, chrome.runtime and chrome.tabs shims. Compatibility Mode does not receive uploads yet.</p>';
		const last = panel.querySelector(".settings-section:last-of-type");
		if (last && last.parentNode === panel) panel.insertBefore(section, last);
		else panel.appendChild(section);

		statusNode = section.querySelector("#hj-ext-status");
		const drop = section.querySelector("#hj-ext-drop");
		const fileInput = section.querySelector("#hj-ext-file");
		const folderInput = section.querySelector("#hj-ext-folder");
		const listNode = section.querySelector("#hj-ext-list");

		drop.addEventListener("click", () => fileInput.click());
		drop.addEventListener("keydown", (event) => {
			if (event.key === "Enter" || event.key === " ") {
				event.preventDefault();
				fileInput.click();
			}
		});
		["dragenter", "dragover"].forEach((type) =>
			drop.addEventListener(type, (event) => {
				event.preventDefault();
				drop.dataset.active = "true";
			})
		);
		["dragleave", "dragend"].forEach((type) => drop.addEventListener(type, () => (drop.dataset.active = "false")));
		drop.addEventListener("drop", async (event) => {
			event.preventDefault();
			drop.dataset.active = "false";
			const files = [...(event.dataTransfer?.files || [])];
			if (!files.length) return;
			if (files.some((file) => /manifest\.json$/i.test(file.name) && !file.webkitRelativePath)) {
				await handleFolder(files);
				return;
			}
			for (const file of files) {
				if (/\.(zip|crx)$/i.test(file.name)) await handleArchive(file);
			}
		});
		fileInput.addEventListener("change", async () => {
			for (const file of [...fileInput.files]) await handleArchive(file);
			fileInput.value = "";
		});
		folderInput.addEventListener("change", async () => {
			await handleFolder([...folderInput.files]);
			folderInput.value = "";
		});

		renderList(listNode);
	}

	function setup() {
		buildSection();
		if (iframe) {
			iframe.addEventListener("load", () => {
				runInFrame();
				setTimeout(runInFrame, 400);
			});
		}
		refresh().catch(() => {});
	}

	if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", setup);
	else setup();

	window.HyperJetExtensions = {
		install: installFiles,
		list,
		remove,
		setEnabled,
		refresh,
		runInFrame,
		isSafeAttribute,
		createNode,
		/** Options for a Neko container that imports uploaded extensions. */
		async nekoManifest() {
			const records = await list();
			return records
				.filter((record) => record.enabled)
				.map((record) => ({
					id: record.id,
					name: record.name,
					version: record.version,
					files: Object.keys(record.files || {}),
				}));
		},
	};
})();
