"use strict";

const stockSW = (self.HYPERJET_CONFIG && self.HYPERJET_CONFIG.proxy.serviceWorkerUrl) || "/sw.js";
const swAllowedHostnames = ["localhost", "127.0.0.1"];
const CONTROLLER_TIMEOUT_MS = 15000;
let swRegistrationPromise = null;

function waitForController(timeoutMs = 6000) {
	return new Promise((resolve) => {
		if (navigator.serviceWorker.controller) {
			resolve(true);
			return;
		}
		let settled = false;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			navigator.serviceWorker.removeEventListener("controllerchange", onChange);
			resolve(value);
		};
		const onChange = () => {
			if (navigator.serviceWorker.controller) finish(true);
		};
		const timer = setTimeout(() => finish(!!navigator.serviceWorker.controller), timeoutMs);
		navigator.serviceWorker.addEventListener("controllerchange", onChange);
	});
}

/**
 * Register the HyperJet service worker and resolve to true once it controls
 * this page. Shared by launch, prefetch, and 404.html.
 *
 * Slow mobile networks can take several seconds to install the worker, so the
 * wait is long and the result is cached only when the worker took control.
 */
async function registerSW() {
	if (swRegistrationPromise) return swRegistrationPromise;

	if (!("serviceWorker" in navigator)) {
		if (location.protocol !== "https:" && !swAllowedHostnames.includes(location.hostname)) {
			throw new Error("Service workers need HTTPS (or localhost).");
		}
		throw new Error("This browser does not support service workers.");
	}

	swRegistrationPromise = (async () => {
		try {
			let registration = await navigator.serviceWorker.getRegistration("/");
			if (!registration) {
				registration = await navigator.serviceWorker.register(stockSW, {
					scope: "/",
					updateViaCache: "none",
				});
			} else if (!registration.active || registration.installing || registration.waiting) {
				try {
					await registration.update();
				} catch {}
			}
			await navigator.serviceWorker.ready;
			let controlled = navigator.serviceWorker.controller ? true : await waitForController(CONTROLLER_TIMEOUT_MS);
			if (!controlled) {
				if (registration.active) {
					try {
						registration.active.postMessage({ type: "hyperjet:claim" });
					} catch {}
					controlled = await waitForController(1500);
				}
			}
			if (!controlled) swRegistrationPromise = null;
			return controlled;
		} catch (err) {
			swRegistrationPromise = null;
			throw err;
		}
	})();

	return swRegistrationPromise;
}
