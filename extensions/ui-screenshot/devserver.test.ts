import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import {
	appFolder,
	onDevServer,
	pageUrl,
	parseCwds,
	parseListeners,
	probeServers,
	serversUnder,
	webUrl,
} from "./devserver.ts";

const listening = [
	"p169",
	"f46",
	"n[::1]:5174",
	"p97091",
	"f40",
	"n[::1]:5173",
	"n127.0.0.1:24678",
	"p68647",
	"f3",
	"n*:9507",
	"",
].join("\n");
const cwdOut = [
	"p169",
	"fcwd",
	"n/repo/app2/frontend/apps/web",
	"p97091",
	"fcwd",
	"n/repo/app/frontend/apps/web",
	"p68647",
	"fcwd",
	"n/repo/app/backend-python/users",
].join("\n");

test("parseListeners keeps every port of a pid, IPv4 and IPv6", () => {
	assert.deepEqual(parseListeners(listening), [
		{ pid: 169, port: 5174 },
		{ pid: 97091, port: 5173 },
		{ pid: 97091, port: 24678 },
		{ pid: 68647, port: 9507 },
	]);
});

test("serversUnder ignores the same app running from a sibling checkout", () => {
	const listeners = parseListeners(listening);
	const cwds = parseCwds(cwdOut);
	const app = "/repo/app/frontend/apps/web";
	assert.deepEqual(
		serversUnder(listeners, cwds, app).map((s) => s.port),
		[5173, 24678],
	);
	assert.deepEqual(
		serversUnder(listeners, cwds, "/repo/app2/frontend/apps/web").map(
			(s) => s.port,
		),
		[5174],
	);
});

test("serversUnder the repo root finds every server of that checkout", () => {
	const servers = serversUnder(
		parseListeners(listening),
		parseCwds(cwdOut),
		"/repo/app",
	);
	assert.deepEqual(
		servers.map((s) => s.cwd),
		[
			"/repo/app/frontend/apps/web",
			"/repo/app/backend-python/users",
			"/repo/app/frontend/apps/web",
		],
	);
});

test("serversUnder does not match a checkout whose name only shares a prefix", () => {
	const cwds = new Map([[1, "/repo/app2/frontend/apps/web"]]);
	assert.deepEqual(
		serversUnder([{ pid: 1, port: 5174 }], cwds, "/repo/app"),
		[],
	);
	assert.deepEqual(
		serversUnder([{ pid: 1, port: 5174 }], cwds, "/repo/app/frontend/apps/web"),
		[],
	);
});

test("appFolder rejects folders outside the repo", () => {
	assert.equal(appFolder("frontend/apps/webapp-v2"), "frontend/apps/webapp-v2");
	for (const bad of ["/etc", "../other", "frontend/../../x"])
		assert.throws(() => appFolder(bad), /inside the repo/);
});

test("pageUrl keeps the path on the dev server", () => {
	const base = "http://localhost:5173";
	assert.equal(pageUrl("/settings?tab=1", base).href, `${base}/settings?tab=1`);
	for (const bad of ["//evil.com/x", "/\\evil.com/x", "http://evil.com/"])
		assert.throws(() => pageUrl(bad, base), /stay on the dev server/);
});

test("onDevServer accepts any loopback name on the same port", () => {
	const base = "http://localhost:5173";
	for (const ok of ["http://127.0.0.1:5173/x", "http://[::1]:5173/"])
		assert.ok(onDevServer(new URL(ok), base), ok);
	for (const bad of [
		"http://localhost:5174/",
		"https://localhost:5173/",
		"http://evil.com:5173/",
	])
		assert.ok(!onDevServer(new URL(bad), base), bad);
});

test("webUrl takes only absolute http(s) addresses", () => {
	assert.equal(
		webUrl("https://example.com/a?b=1").href,
		"https://example.com/a?b=1",
	);
	for (const bad of [
		"example.com",
		"/settings",
		"file:///etc/passwd",
		"javascript:alert(1)",
	])
		assert.throws(() => webUrl(bad), /absolute http\(s\)/);
});

/** A server that answers with `type` once `readyMs` have passed since it started. */
async function server(type: string, readyMs = 0) {
	const ready = Date.now() + readyMs;
	const s = createServer((_req, res) => {
		setTimeout(
			() => res.writeHead(200, { "content-type": type }).end("ok"),
			Math.max(0, ready - Date.now()),
		);
	});
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	const base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
	const close = () => {
		s.closeAllConnections();
		s.close();
	};
	return { base, close };
}

test("a busy server is waited for until it answers with a page", async () => {
	const busy = await server("text/html", 300);
	const debug = await server("application/json");
	const probes = await probeServers([busy.base, debug.base], {
		waitMs: 2_000,
		probeMs: 100,
	});
	assert.deepEqual(
		probes.map((p) => p.html),
		[true, false],
	);
	busy.close();
	debug.close();
});

test("servers that answer without a page are not waited for", async () => {
	const api = await server("application/json");
	const started = Date.now();
	const [probe] = await probeServers([api.base], {
		waitMs: 2_000,
		probeMs: 100,
	});
	assert.deepEqual(probe, { base: api.base, html: false, busy: false });
	assert.ok(Date.now() - started < 1_000);
	api.close();
});

test("a server still busy at the deadline is reported busy", async () => {
	const stuck = await server("text/html", 5_000);
	const [probe] = await probeServers([stuck.base], {
		waitMs: 300,
		probeMs: 100,
	});
	assert.deepEqual(probe, { base: stuck.base, html: false, busy: true });
	stuck.close();
});
