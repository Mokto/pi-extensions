import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { after, before, test } from "node:test";
import { trackPageRequests } from "./settle.ts";

const { chromium }: typeof import("playwright-core") = createRequire(
	`${homedir()}/.pi/agent/npm/package.json`,
)("playwright-core");

const PAGE = `<button>Load</button><button id="later">Later</button><output></output>
<script>
	const load = async () => {
		document.querySelector("output").textContent = await (await fetch("/api")).text();
	};
	load();
	document.querySelector("button").onclick = load;
	document.querySelector("#later").onclick = () => setTimeout(load, 100);
</script>`;

let browser: import("playwright-core").Browser;
let server: Server;
let origin: string;
let calls = 0;
before(async () => {
	server = createServer((req, res) => {
		if (req.url === "/api") {
			calls += 1;
			setTimeout(() => res.end(`call ${calls}`), 1_500);
		} else res.end(PAGE);
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	browser = await chromium.launch();
});
after(async () => {
	await browser.close();
	server.close();
});

test("a later wait follows a click that fetches the same address again", async () => {
	const page = await browser.newPage();
	const settled = trackPageRequests(page, "127.0.0.1");
	await page.goto(origin);
	await settled();
	assert.equal(await page.textContent("output"), "call 1");
	await page.click("text=Load");
	await settled();
	assert.equal(await page.textContent("output"), "call 2");
});

test("a wait catches a request that starts just after the click", async () => {
	const page = await browser.newPage();
	const settled = trackPageRequests(page, "127.0.0.1");
	await page.goto(origin);
	await settled();
	const before = await page.textContent("output");
	await page.click("#later");
	await settled();
	assert.notEqual(await page.textContent("output"), before);
});
