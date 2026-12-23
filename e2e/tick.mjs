// Preloaded into the test server: one-minute timers (scheduler, IMAP credential re-check) fire when the test writes a new
// value to E2E_TICK_FILE instead of on the clock. Everything else in the server is what production runs.
import { readFileSync } from "node:fs";
const real = globalThis.setInterval;
const read = () => { try { return readFileSync(process.env.E2E_TICK_FILE, "utf8"); } catch { return ""; } };
globalThis.setInterval = (run, ms, ...args) => {
	if (ms !== 60_000) return real(run, ms, ...args);
	let seen = read();
	return real(() => { const now = read(); if (now !== seen) { seen = now; run(...args); } }, 200);
};
