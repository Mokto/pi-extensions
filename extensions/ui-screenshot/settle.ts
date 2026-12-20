import { isLoopback } from "./devserver.ts";

type Page = import("playwright-core").Page;

const SETTLE_MS = 500;
const MAX_SETTLE_MS = 10_000;
const OPEN_REQUEST_MS = 3_000;

// networkidle never settles on pages with a persistent WebSocket or third-party
// analytics beacons, so this only waits on requests to the page's own host (the
// requested one, or where it redirected) and to local services (a dev server's
// modules and backend APIs). Repeats of an address within one wait are polling,
// and a request open longer than OPEN_REQUEST_MS is a stream or long-poll:
// neither is waited on. Each wait forgets the addresses it saw, so a click that
// fetches the same address again is waited on by the next one.
export function trackPageRequests(
	page: Page,
	host: string,
	signal?: AbortSignal,
): () => Promise<string> {
	const inflight = new Map<unknown, number>();
	const seen = new Set<string>();
	let lastChange = Date.now();
	page.on("request", (r) => {
		const { hostname, origin, pathname } = new URL(r.url());
		const key = `${r.method()} ${origin}${pathname}`;
		if (
			(hostname === host ||
				hostname === new URL(page.url()).hostname ||
				isLoopback(hostname)) &&
			r.resourceType() !== "websocket" &&
			r.resourceType() !== "eventsource" &&
			!seen.has(key)
		) {
			seen.add(key);
			inflight.set(r, Date.now());
			lastChange = Date.now();
		}
	});
	const done = (r: unknown) => {
		if (inflight.delete(r)) lastChange = Date.now();
	};
	page.on("requestfinished", done);
	page.on("requestfailed", done);
	const settle = async () => {
		// A click's fetch can start a tick or a timer after click() resolves, so
		// every wait gets a full quiet window of its own.
		lastChange = Date.now();
		const deadline = Date.now() + MAX_SETTLE_MS;
		while (Date.now() < deadline) {
			signal?.throwIfAborted();
			const now = Date.now();
			const loading = [...inflight.values()].some(
				(start) => now - start < OPEN_REQUEST_MS,
			);
			if (!loading && now - lastChange >= SETTLE_MS)
				return inflight.size
					? ` (${inflight.size} request${inflight.size > 1 ? "s" : ""} still open after ${OPEN_REQUEST_MS / 1000}s, not waited on)`
					: "";
			await new Promise((r) => setTimeout(r, 100));
		}
		return ` (still loading after ${MAX_SETTLE_MS / 1000}s)`;
	};
	return () => settle().finally(() => seen.clear());
}
