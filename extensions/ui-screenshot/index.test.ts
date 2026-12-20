import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const { loadExtensions } = await import(
	`${homedir()}/.pi/agent/npm/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js`
);
const cwd = fileURLToPath(new URL(".", import.meta.url));
const { extensions, errors } = await loadExtensions(
	[join(cwd, "index.ts")],
	cwd,
);
assert.deepEqual(errors, []);
const tool = extensions[0].tools.get("ui_screenshot").definition;
const dir = await mkdtemp(join(tmpdir(), "ui-screenshot-test-"));
let server: ReturnType<typeof createServer>;
let origin: string;

before(async () => {
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-keyout",
			join(dir, "key.pem"),
			"-out",
			join(dir, "cert.pem"),
			"-days",
			"1",
			"-subj",
			"/CN=localhost",
		],
		{ stdio: "ignore" },
	);
	server = createServer(
		{
			key: await readFile(join(dir, "key.pem")),
			cert: await readFile(join(dir, "cert.pem")),
		},
		(req, res) => {
			if (req.url === "/redirect") {
				res.writeHead(302, { location: "/final" }).end();
				return;
			}
			res
				.writeHead(200, { "content-type": "text/html" })
				.end(
					`<h1>${req.url}</h1>${req.url === "/final" ? '<iframe src="/frame"></iframe>' : ""}`,
				);
		},
	);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
	if (server) {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	await rm(dir, { recursive: true, force: true });
});

test("self-signed localhost HTTPS works and script navigation updates the label", async () => {
	const labels: string[] = [];
	const result = await tool.execute(
		"script",
		{
			url: `${origin}/start`,
			script: `await page.goto(${JSON.stringify(`${origin}/final`)}); await shot("h1");`,
		},
		undefined,
		(update: { details: { _label: string } }) =>
			labels.push(update.details._label),
		{ cwd },
	);
	assert.ok(labels.includes(`Browser script on ${origin}/start`));
	assert.equal(labels.at(-1), `Browser script on ${origin}/final`);
	assert.ok(labels.every((label) => !label.includes("/frame")));
	assert.equal(result.details._label, labels.at(-1));
	assert.ok(result.content[0].text.startsWith(`Script on ${origin}/final`));
	assert.equal(result.content[1].type, "image");
});

test("a redirected screenshot reports the page it captured", async () => {
	const result = await tool.execute(
		"screenshot",
		{ url: `${origin}/redirect` },
		undefined,
		undefined,
		{ cwd },
	);
	assert.equal(result.details._label, `Screenshot ${origin}/final`);
	assert.ok(result.content[0].text.startsWith(`${origin}/final,`));
});
