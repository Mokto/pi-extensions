import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { after, before, test } from "node:test";
import { drawCursor, recordVideo } from "./video.ts";

const { chromium }: typeof import("playwright-core") = createRequire(
	`${homedir()}/.pi/agent/npm/package.json`,
)("playwright-core");

let browser: import("playwright-core").Browser;
before(async () => {
	browser = await chromium.launch();
});
after(() => browser.close());

const PAGE =
	'<button style="position: absolute; left: 400px; top: 300px">Save</button>';

test("the circle follows the mouse and rings where the click landed", async () => {
	const context = await browser.newContext();
	await context.addInitScript(drawCursor);
	const page = await context.newPage();
	await page.goto(`data:text/html,${PAGE}`);
	await page.mouse.move(50, 50);
	await page.click("button");
	const ring = page.locator("ui-screenshot-cursor .ring");
	await ring.waitFor({ state: "attached", timeout: 1_000 });
	const button = await page.locator("button").boundingBox();
	const dot = await page.locator("ui-screenshot-cursor .dot").boundingBox();
	assert.ok(button && dot);
	assert.ok(
		Math.abs(dot.x + dot.width / 2 - (button.x + button.width / 2)) < 2 &&
			Math.abs(dot.y + dot.height / 2 - (button.y + button.height / 2)) < 2,
		"the circle sits on the button's centre once the ring shows",
	);
	await ring.waitFor({ state: "detached", timeout: 2_000 });
	await context.close();
});

test("the circle is black on a light page and white on a dark one", async () => {
	const context = await browser.newContext();
	await context.addInitScript(drawCursor);
	const page = await context.newPage();
	const ink = async () => {
		await page.mouse.move(60, 60);
		await page.mouse.move(80, 80);
		return page
			.locator("ui-screenshot-cursor .dot")
			.evaluate((e) => getComputedStyle(e).backgroundColor);
	};
	await page.goto(`data:text/html,${PAGE}`);
	assert.equal(await ink(), "rgba(0, 0, 0, 0.4)");
	await page.goto(
		`data:text/html,<body style="background: oklch(0.2 0.02 260)">${PAGE}`,
	);
	assert.equal(await ink(), "rgba(255, 255, 255, 0.4)");
	await context.close();
});

test("a recording saves a video and returns frames from it", async () => {
	const page = await browser.newPage({
		viewport: { width: 640, height: 360 },
	});
	await page.addInitScript(drawCursor);
	await page.setContent(PAGE);
	const { path, seconds, frames } = await recordVideo(page, async () => {
		await page.mouse.move(50, 50);
		await page.waitForTimeout(1_200);
		await page.click("button");
		await page.waitForTimeout(1_200);
	});
	assert.ok(statSync(path).size > 0, "the video file has content");
	assert.ok(seconds >= 2.4, "the recording covers the whole run");
	assert.ok(frames.length >= 2 && frames.length <= 4);
	assert.ok(
		frames.every((f) => f[0] === 0xff && f[1] === 0xd8),
		"JPEGs",
	);
	await rm(dirname(path), { recursive: true });
	await page.close();
});

test("a failing script keeps its own error and leaves no video behind", async () => {
	const page = await browser.newPage();
	let dir = "";
	const start = page.screencast.start.bind(page.screencast);
	page.screencast.start = (options) => {
		dir = dirname(options?.path ?? "");
		return start(options);
	};
	await assert.rejects(
		recordVideo(page, async () => {
			await page.close();
			throw new Error("script broke");
		}),
		/script broke/,
	);
	assert.ok(dir && !existsSync(dir), "the partial video is deleted");
});
