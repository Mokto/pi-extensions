import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { runInNewContext } from "node:vm";
import { compileScript, MAX_SHOTS, MAX_SIDE_PX, runScript } from "./script.ts";

const { chromium }: typeof import("playwright-core") = createRequire(
	`${homedir()}/.pi/agent/npm/package.json`,
)("playwright-core");

let browser: import("playwright-core").Browser;
before(async () => {
	browser = await chromium.launch();
});
after(() => browser.close());

async function page() {
	const context = await browser.newContext();
	const p = await context.newPage();
	await p.setContent('<h1 style="width: 120px">Hello</h1>');
	return { page: p, context };
}

test("logs, the return value and shots come back", async () => {
	const { page: p, context } = await page();
	const { text, pngs } = await runScript(
		compileScript(`
			console.log("title", await page.textContent("h1"));
			await shot();
			await shot("h1");
			return { width: (await page.locator("h1").boundingBox()).width };
		`),
		p,
		context,
	);
	assert.equal(text, 'title Hello\n{\n  "width": 120\n}');
	assert.equal(pngs.length, 2);
	assert.ok(pngs[1].length < pngs[0].length, "the element shot is a crop");
});

test("shot() waits for the page to settle first", async () => {
	const { page: p, context } = await page();
	const { text } = await runScript(
		compileScript('await shot("h1"); return await page.textContent("h1");'),
		p,
		context,
		() => p.setContent("<h1>Settled</h1>"),
	);
	assert.equal(text, "Settled");
});

test("values JSON can't hold still come back", async () => {
	const { page: p, context } = await page();
	const { text } = await runScript(
		compileScript("console.log(1n); const o = {}; o.o = o; return o;"),
		p,
		context,
	);
	assert.equal(text, "1\n[object Object]");
});

test("a logged error keeps its message", async () => {
	const { page: p, context } = await page();
	const { text } = await runScript(
		compileScript('console.log(new Error("nope"));'),
		p,
		context,
	);
	assert.match(text, /^Error: nope/);
});

test("long output keeps its end", async () => {
	const { page: p, context } = await page();
	const { text } = await runScript(
		compileScript(
			'for (let i = 0; i < 5000; i++) console.log("line " + i); return "done";',
		),
		p,
		context,
	);
	assert.ok(text.length < 21_000);
	assert.match(text, /^\(first \d+ characters cut\)/);
	assert.match(text, /line 4999\ndone$/);
});

test("a syntax error is reported before anything runs", () => {
	assert.throws(() => compileScript("await ("), /script doesn't parse/);
});

test("a failure keeps what was logged before it", async () => {
	const { page: p, context } = await page();
	await assert.rejects(
		runScript(
			compileScript('console.log("got here"); throw new Error("boom");'),
			p,
			context,
		),
		/script failed: boom\nLogged before it failed:\ngot here/,
	);
});

for (const owner of ["page", "context", "new tab"]) {
	test(`${owner} route handler errors fail the check without exiting pi`, async () => {
		const { page: p, context } = await page();
		try {
			await assert.rejects(
				runScript(
					async (page, context) => {
						const tab = owner === "new tab" ? await context.newPage() : page;
						const router = owner === "context" ? context : tab;
						await router.route("**/check", async () => {
							await Promise.resolve();
							throw new Error("request handler failed");
						});
						await tab.goto("http://example.test/check");
					},
					p,
					context,
					async () => {},
					1000,
				),
				/script failed: request handler failed/,
			);
		} finally {
			await context.close();
		}
	});
}

for (const times of [undefined, 1]) {
	test(
		times === 1
			? "ignoreErrors does not cover an expired route"
			: "unrouteAll can ignore an in-flight handler's error",
		async () => {
			const { page: p, context } = await page();
			try {
				const result = runScript(
					async (tab) => {
						const removed = Promise.withResolvers<void>();
						await tab.route(
							"**/check",
							async (route) => {
								await route.fulfill({ body: "ok" });
								await removed.promise;
								throw new Error("handler failed after cleanup");
							},
							{ times },
						);
						await tab.goto("http://example.test/check");
						await tab.unrouteAll({ behavior: "ignoreErrors" });
						removed.resolve();
						return await tab.textContent("body");
					},
					p,
					context,
					async () => {},
					1000,
				);
				if (times === 1)
					await assert.rejects(
						result,
						/script failed: handler failed after cleanup/,
					);
				else assert.equal((await result).text, "ok");
			} finally {
				await context.close();
			}
		},
	);
}

test("a throwing URL matcher fails the check without exiting pi", async () => {
	const { page: p, context } = await page();
	try {
		await assert.rejects(
			runScript(
				compileScript(`
					await context.route("**/check", route => route.fulfill({ body: "ok" }));
					await page.route(() => { throw new Error("matcher failed"); }, () => {});
					await page.goto("http://example.test/check");
				`),
				p,
				context,
				async () => {},
				1000,
			),
			/script failed: matcher failed/,
		);
	} finally {
		await context.close();
	}
});

test("a rejecting async URL matcher fails the check without exiting pi", async () => {
	const { page: p, context } = await page();
	try {
		await assert.rejects(
			runScript(
				compileScript(`
					await context.route("**/check", route => route.fulfill({ body: "fallback" }));
					await page.route(async () => { throw new Error("async matcher failed"); },
						route => route.fulfill({ body: "matched" }));
					await page.goto("http://example.test/check");
				`),
				p,
				context,
				async () => {},
				1000,
			),
			/script failed: Route URL matchers must return a boolean synchronously/,
		);
	} finally {
		await context.close();
	}
});

const checkMatcher = (url: URL) => url.pathname === "/check";
for (const [label, pattern, equivalent] of [
	["glob", "**/check", "**/check"],
	["URL matcher", checkMatcher, checkMatcher],
	["cross-realm regex", runInNewContext("/check$/") as RegExp, /check$/],
] as const) {
	test(`unroute can remove a specific handler for a ${label}`, async () => {
		const { page: p, context } = await page();
		try {
			const { text } = await runScript(
				async (tab) => {
					await tab.route("**/check", (route) =>
						route.fulfill({ body: "kept" }),
					);
					const removed: Parameters<typeof tab.route>[1] = (route) =>
						route.fulfill({ body: "removed" });
					await tab.route(pattern, removed);
					await tab.unroute(equivalent, removed);
					await tab.goto("http://example.test/check");
					return await tab.textContent("body");
				},
				p,
				context,
			);
			assert.equal(text, "kept");
		} finally {
			await context.close();
		}
	});
}

test("shots are capped", async () => {
	const { page: p, context } = await page();
	await assert.rejects(
		runScript(
			compileScript(`for (let i = 0; i <= ${MAX_SHOTS}; i++) await shot();`),
			p,
			context,
		),
		/at most/,
	);
});

test("a script that never ends times out", async () => {
	const { page: p, context } = await page();
	await assert.rejects(
		runScript(
			compileScript("await new Promise(() => {});"),
			p,
			context,
			async () => {},
			200,
		),
		/still running after 0.2s/,
	);
});

test("a getByRole timeout identifies the missing control", async () => {
	const { page: p, context } = await page();
	await assert.rejects(
		runScript(
			compileScript(
				"await page.getByRole('button', { name: 'Save' }).click({ timeout: 100 });",
			),
			p,
			context,
		),
		/waiting for getByRole\('button', \{ name: 'Save' \}\).*Check the selector/,
	);
});

test("an action that finds nothing names its selector and how to check it", async () => {
	const { page: p, context } = await page();
	await assert.rejects(
		runScript(
			compileScript('await page.locator("#nope").click({ timeout: 100 });'),
			p,
			context,
		),
		/script failed: locator\.click: Timeout 100ms exceeded\. \(waiting for locator\('#nope'\)\) Check the selector/,
	);
});

test("pauses are added up", async () => {
	const { page: p, context } = await page();
	const { pausedMs } = await runScript(
		compileScript(
			"await page.waitForTimeout(20); await page.waitForTimeout(30);",
		),
		p,
		context,
	);
	assert.equal(pausedMs, 50);
});

test("shot() with a scale number points to the tool's scale", async () => {
	const { page: p, context } = await page();
	await assert.rejects(
		runScript(compileScript('await shot("h1", { scale: 2 });'), p, context),
		/takes no scale number/,
	);
});

test("an import says scripts can't import", async () => {
	const { page: p, context } = await page();
	await assert.rejects(
		runScript(compileScript('require("node:fs");'), p, context),
		/require is not defined Scripts can't import modules/,
	);
});

for (const ext of ["png", "jpg", "webp"]) {
	test(`an oversized ${ext} shot is saved but not attached`, async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "ui-screenshot-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const path = join(dir, `tall.${ext}`);
		const { page: p, context } = await page();
		await p.setContent(
			`<main style="width: 120px; height: ${MAX_SIDE_PX + 1}px">Tall</main><h1>Hi</h1>`,
		);
		const { text, pngs } = await runScript(
			compileScript(
				`await shot("main", { path: ${JSON.stringify(path)} }); await shot("h1");`,
			),
			p,
			context,
		);
		assert.equal(pngs.length, 1);
		assert.match(text, /shot\("main"\) left out: it is 120x8001 px/);
		assert.ok((await stat(path)).size > 0);
	});
}

test("oversized shots count toward the capture limit", async () => {
	const { page: p, context } = await page();
	await p.setContent(
		`<main style="width: 120px; height: ${MAX_SIDE_PX + 1}px">Tall</main>`,
	);
	await assert.rejects(
		runScript(
			compileScript(
				`for (let i = 0; i <= ${MAX_SHOTS}; i++) await shot("main");`,
			),
			p,
			context,
		),
		/at most/,
	);
});
