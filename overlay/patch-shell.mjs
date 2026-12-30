// Patch the upstream HyperJet web shell for the Material UI demo overlay.
//
// Usage: node overlay/patch-shell.mjs path/to/apps/web/public/index.js
//
// 1. Remove the top-left brand icon code, because the demo top bar starts
//    with browser navigation buttons and has no HyperJet icon on the left.
// 2. Keep the Material Icons Round icon when the Compatibility Mode link text
//    is rendered from config.js.
//
// The patch is idempotent: an already patched index.js (shipped in overlay)
// passes through unchanged.

import fs from "node:fs";

const target = process.argv[2];
if (!target) {
	console.error("usage: node overlay/patch-shell.mjs <path/to/apps/web/public/index.js>");
	process.exit(1);
}

let js = fs.readFileSync(target, "utf8");

const removeLines = [
	'const brandHome = document.getElementById("brand-home");\n',
	'brandHome.addEventListener("click", showStartPage);\n',
];

const alreadyPatched = js.includes('compatIcon.textContent = "open_in_new"');
for (const line of removeLines) {
	if (js.includes(line)) {
		js = js.replace(line, "");
	} else if (!alreadyPatched) {
		console.error("[hyperjet-demo] expected upstream line was not found: " + line.trim());
		process.exit(1);
	}
}

const oldCompat = [
	"\tsettingsCompatLink.href = url;",
	"\tsettingsCompatLink.textContent = label;",
	"\tsettingsCompatLink.title = hint;",
].join("\n");

const newCompat = [
	"\tsettingsCompatLink.href = url;",
	'\tsettingsCompatLink.textContent = "";',
	'\tconst compatIcon = document.createElement("span");',
	'\tcompatIcon.className = "material-icons-round";',
	'\tcompatIcon.setAttribute("aria-hidden", "true");',
	'\tcompatIcon.textContent = "open_in_new";',
	'\tsettingsCompatLink.append(compatIcon, " ", label);',
	"\tsettingsCompatLink.title = hint;",
].join("\n");

if (js.includes(oldCompat)) {
	js = js.replace(oldCompat, newCompat);
} else if (!js.includes('compatIcon.textContent = "open_in_new"')) {
	console.error("[hyperjet-demo] could not patch the Compatibility Mode link; upstream index.js changed.");
	process.exit(1);
}

if (js.includes("brand-home") || js.includes("brandHome")) {
	console.error("[hyperjet-demo] brand icon references remain after patching.");
	process.exit(1);
}

fs.writeFileSync(target, js);
console.log("[hyperjet-demo] patched web shell: " + target);
