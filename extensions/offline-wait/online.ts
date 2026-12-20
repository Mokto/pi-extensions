import { setTimeout as sleep } from "node:timers/promises";

// Plain HTTP with redirects off, so a Wi-Fi login page (which redirects or rewrites the body) counts as offline.
const PROBES: [string, (res: Response) => Promise<boolean>][] = [
	[
		"http://captive.apple.com/hotspot-detect.html",
		async (res) => (await res.text()).includes("Success"),
	],
	[
		"http://connectivitycheck.gstatic.com/generate_204",
		async (res) => res.status === 204,
	],
];

export async function isOnline(timeoutMs = 3000): Promise<boolean> {
	const signal = AbortSignal.timeout(timeoutMs);
	try {
		return await Promise.any(
			PROBES.map(async ([url, ok]) => {
				if (!(await ok(await fetch(url, { signal, redirect: "manual" }))))
					throw new Error(`${url} answered unexpectedly`);
				return true;
			}),
		);
	} catch {
		return false;
	}
}

/** Resolves true once `check` passes, false if `signal` aborts first. `onWait` runs after each failed check. */
export async function waitUntilOnline(
	check: () => Promise<boolean>,
	opts: {
		signal?: AbortSignal;
		intervalMs: number;
		onWait: (offlineMs: number) => void;
	},
): Promise<boolean> {
	const start = Date.now();
	while (!opts.signal?.aborted) {
		if (await check()) return true;
		opts.onWait(Date.now() - start);
		try {
			await sleep(opts.intervalMs, undefined, { signal: opts.signal });
		} catch {
			return false;
		}
	}
	return false;
}
