export type Listener = { pid: number; port: number };
export type Server = { port: number; cwd: string };

/** Parses `lsof -nP -iTCP -sTCP:LISTEN -Fpn` into (pid, port) pairs. */
export function parseListeners(out: string): Listener[] {
	const listeners: Listener[] = [];
	let pid = 0;
	for (const line of out.split("\n")) {
		if (line.startsWith("p")) pid = Number(line.slice(1));
		const port = line.startsWith("n")
			? Number(line.slice(line.lastIndexOf(":") + 1))
			: Number.NaN;
		if (pid && Number.isInteger(port)) listeners.push({ pid, port });
	}
	return listeners;
}

/** Parses `lsof -a -d cwd -p <pids> -Fpn` into pid → working directory. */
export function parseCwds(out: string): Map<number, string> {
	const cwds = new Map<number, string>();
	let pid = 0;
	for (const line of out.split("\n")) {
		if (line.startsWith("p")) pid = Number(line.slice(1));
		else if (line.startsWith("n") && pid) cwds.set(pid, line.slice(1));
	}
	return cwds;
}

/** An `app` given as a folder, rejected if it points outside the repo. */
export function appFolder(app: string): string {
	if (app.startsWith("/") || app.split("/").includes(".."))
		throw new Error("app must be a folder inside the repo.");
	return app;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isLoopback(hostname: string): boolean {
	return LOOPBACK.has(hostname);
}

/** Whether `url` is on the dev server at `base`, under any loopback name for it. */
export function onDevServer(url: URL, base: string): boolean {
	const { protocol, port } = new URL(base);
	return (
		url.protocol === protocol && url.port === port && isLoopback(url.hostname)
	);
}

/** `path` on the dev server at `base`, rejected if it resolves elsewhere (e.g. //host). */
export function pageUrl(path: string, base: string): URL {
	const url = new URL(path, base);
	if (!onDevServer(url, base))
		throw new Error("path must stay on the dev server.");
	return url;
}

/** An absolute http(s) address, opened as-is. */
export function webUrl(raw: string): URL {
	const error =
		"url must be an absolute http(s) address, e.g. https://example.com.";
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(error);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:")
		throw new Error(error);
	return url;
}

/** `busy`: no answer within the wait, as when the server is rebuilding. */
export type Probe = { base: string; html: boolean; busy: boolean };

async function probe(
	base: string,
	ms: number,
	signal?: AbortSignal,
): Promise<Probe> {
	const timeout = AbortSignal.timeout(ms);
	try {
		const res = await fetch(base, {
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
		await res.body?.cancel();
		const html = res.headers.get("content-type")?.includes("text/html");
		return { base, html: !!html, busy: false };
	} catch {
		signal?.throwIfAborted();
		return { base, html: false, busy: timeout.aborted };
	}
}

/**
 * Asks each base for its front page, again while any is busy and none has
 * answered with HTML, until `waitMs` has passed.
 */
export async function probeServers(
	bases: string[],
	{
		waitMs,
		probeMs,
		signal,
	}: { waitMs: number; probeMs: number; signal?: AbortSignal },
): Promise<Probe[]> {
	const deadline = Date.now() + waitMs;
	for (;;) {
		const left = Math.max(1, Math.min(probeMs, deadline - Date.now()));
		const probes = await Promise.all(bases.map((b) => probe(b, left, signal)));
		if (
			probes.some((p) => p.html) ||
			!probes.some((p) => p.busy) ||
			Date.now() >= deadline
		)
			return probes;
	}
}

/**
 * Servers started from `dir` or below, lowest port first. Matching on the
 * working directory ignores the same app served from another checkout:
 * several checkouts run their dev servers side by side on neighbouring ports,
 * and a screenshot of the wrong one shows a different branch's code without
 * any error.
 */
export function serversUnder(
	listeners: Listener[],
	cwds: Map<number, string>,
	dir: string,
): Server[] {
	return listeners
		.flatMap(({ pid, port }) => {
			const cwd = cwds.get(pid);
			return cwd && (cwd === dir || cwd.startsWith(`${dir}/`))
				? [{ port, cwd }]
				: [];
		})
		.sort((a, b) => a.port - b.port);
}
