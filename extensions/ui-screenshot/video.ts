import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Page = import("playwright-core").Page;

const FRAMES = 4;
const FRAME_EVERY_MS = 1_000;
/** Playwright's showActions holds each click, key press and mouse move this long; it's used only for that pause, with its own cursor and caption off. */
const ACTION_PAUSE_MS = 300;

/**
 * Runs in the page (an init script): a circle that follows the mouse and a
 * ring on each press, since a headless browser draws no pointer. Both are
 * translucent black on a light page and translucent white on a dark one.
 */
export function drawCursor() {
	const GLIDE_MS = 150;
	const KEY = "ui-screenshot-cursor";
	let dot: HTMLElement | undefined;
	let root: ShadowRoot | undefined;
	let host: HTMLElement | undefined;
	let movedAt = 0;
	let at: { x: number; y: number } | null = null;
	// sessionStorage throws on pages without an origin, such as about:blank.
	try {
		at = JSON.parse(sessionStorage.getItem(KEY) ?? "null");
	} catch {}

	const mount = () => {
		if (host?.isConnected) return true;
		if (!document.documentElement) return false;
		if (!host) {
			host = document.createElement(KEY);
			root = host.attachShadow({ mode: "open" });
			root.innerHTML = `<style>
				:host { all: initial; position: fixed; inset: 0; pointer-events: none; z-index: 2147483647; --ink: 0 0 0; }
				:host(.on-dark) { --ink: 255 255 255; }
				.dot, .ring { position: absolute; left: -12px; top: -12px; width: 24px; height: 24px; box-sizing: border-box; border-radius: 50%; }
				.dot { background: rgb(var(--ink) / 0.4); transition: translate ${GLIDE_MS}ms ease-out, scale 120ms ease-out; }
				.dot.pressed { scale: 0.8; }
				.ring { border: 2px solid rgb(var(--ink) / 0.5); animation: ring 450ms ease-out forwards; }
				@keyframes ring { from { scale: 1; opacity: 0.9; } to { scale: 2.4; opacity: 0; } }
			</style>`;
		}
		document.documentElement.append(host);
		return true;
	};

	// ponytail: one colour per page, from the background on body or html; patches
	// of the other shade (a coloured button, a dark menu) get a softer circle.
	// Read on every move, so a theme switch mid-video is followed.
	const pixel = document.createElement("canvas").getContext("2d", {
		willReadFrequently: true,
	});
	const darkPage = () => {
		for (const el of [document.body, document.documentElement]) {
			if (!el || !pixel) continue;
			// Painting the colour converts any CSS colour (oklch included) to sRGB.
			pixel.clearRect(0, 0, 1, 1);
			pixel.fillStyle = getComputedStyle(el).backgroundColor;
			pixel.fillRect(0, 0, 1, 1);
			const [r, g, b, a] = pixel.getImageData(0, 0, 1, 1).data;
			if (a > 128) return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
		}
		return false;
	};

	const place = (x: number, y: number, glide: boolean) => {
		at = { x, y };
		try {
			sessionStorage.setItem(KEY, JSON.stringify(at));
		} catch {}
		if (!mount() || !root) return;
		host?.classList.toggle("on-dark", darkPage());
		if (!dot) {
			dot = document.createElement("div");
			dot.className = "dot";
			root.append(dot);
			glide = false;
		}
		dot.style.transition = glide ? "" : "none";
		// translate, not transform: `scale` would scale a transform's offset too.
		dot.style.translate = `${x}px ${y}px`;
		if (!glide) {
			dot.getBoundingClientRect();
			dot.style.transition = "";
		}
	};

	addEventListener(
		"mousemove",
		(e) => {
			movedAt = performance.now();
			place(e.clientX, e.clientY, true);
		},
		true,
	);
	addEventListener(
		"mousedown",
		(e) => {
			// A click moves and presses at once: wait until the circle has arrived.
			// The glide starts a frame or two after the move, hence the extra 50ms.
			const wait = Math.max(0, GLIDE_MS + 50 - (performance.now() - movedAt));
			setTimeout(() => {
				if (!mount() || !root) return;
				const ring = document.createElement("div");
				ring.className = "ring";
				ring.style.translate = `${e.clientX}px ${e.clientY}px`;
				ring.addEventListener("animationend", () => ring.remove());
				root.append(ring);
				dot?.classList.add("pressed");
				setTimeout(() => dot?.classList.remove("pressed"), 120);
			}, wait);
		},
		true,
	);
	// The mouse keeps its place across a page load; show the circle there.
	const restore = () => at && place(at.x, at.y, false);
	if (!mount()) document.addEventListener("DOMContentLoaded", restore);
	else restore();
}

export type Recording = { path: string; seconds: number; frames: Buffer[] };

/**
 * Records what `run` does on `page` as a .webm the size of the viewport, and
 * keeps up to four frames spread over it so the caller can check the video.
 * If recording or `run` fails, that error is rethrown and the partial video
 * deleted.
 */
export async function recordVideo(
	page: Page,
	run: () => Promise<void>,
): Promise<Recording> {
	// mkdtemp: a private (0700) folder with an unguessable name, since the
	// video can show a logged-in page.
	const dir = await mkdtemp(join(tmpdir(), "ui-screenshot-video-"));
	const path = join(dir, "recording.webm");
	const size = page.viewportSize() ?? { width: 1440, height: 900 };
	const kept: { at: number; data: Buffer }[] = [];
	const started = Date.now();
	let last: Buffer | undefined;
	try {
		await page.screencast.start({
			path,
			size,
			onFrame: ({ data }) => {
				last = data;
				const at = Date.now() - started;
				if (!kept.length || at - kept[kept.length - 1].at >= FRAME_EVERY_MS)
					kept.push({ at, data });
			},
		});
		await page.screencast.showActions({
			cursor: "none",
			duration: ACTION_PAUSE_MS,
			style: { title: "display: none" },
		});
		await run();
		await page.screencast.stop();
	} catch (err) {
		await page.screencast.stop().catch(() => {});
		await rm(dir, { recursive: true, force: true });
		throw err;
	}
	const seconds = (Date.now() - started) / 1000;
	if (last && kept[kept.length - 1]?.data !== last)
		kept.push({ at: seconds * 1000, data: last });
	const n = kept.length;
	const k = Math.min(FRAMES, n);
	const frames = Array.from(
		{ length: k },
		(_, i) => kept[k > 1 ? Math.round((i * (n - 1)) / (k - 1)) : 0].data,
	);
	return { path, seconds, frames };
}
