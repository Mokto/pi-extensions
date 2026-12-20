import { types } from "node:util";

type Page = import("playwright-core").Page;
type BrowserContext = import("playwright-core").BrowserContext;
type ScreenshotOptions = import("playwright-core").PageScreenshotOptions;

type Script = (
	page: Page,
	context: BrowserContext,
	shot: (selector?: string, options?: ScreenshotOptions) => Promise<void>,
	console: Pick<Console, "log" | "info" | "warn" | "error">,
) => Promise<unknown>;

export const MAX_SHOTS = 10;
// Anthropic rejects larger images, and pi keeps an image it can't shrink, so
// one oversized shot breaks every later request in the session.
export const MAX_SIDE_PX = 8000;
export const ACTION_TIMEOUT_MS = 10_000;
const NAVIGATION_TIMEOUT_MS = 30_000;
const SCRIPT_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_CHARS = 20_000;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
	...args: string[]
) => Script;

export function compileScript(body: string): Script {
	try {
		return new AsyncFunction("page", "context", "shot", "console", body);
	} catch (err) {
		throw new Error(`script doesn't parse: ${(err as Error).message}`);
	}
}

function format(v: unknown): string {
	if (typeof v === "string") return v;
	if (v instanceof Error) return v.stack ?? String(v);
	try {
		return JSON.stringify(v, null, 2) ?? String(v);
	} catch {
		return String(v);
	}
}

/** The end of the output, where the return value and the latest logs are. */
function tail(lines: string[]): string {
	const text = lines.join("\n");
	return text.length > MAX_OUTPUT_CHARS
		? `(first ${text.length - MAX_OUTPUT_CHARS} characters cut)\n${text.slice(-MAX_OUTPUT_CHARS)}`
		: text;
}

/** The first line of a script error, with a hint for the mistakes agents repeat. */
function explain(err: unknown): string {
	const message = err instanceof Error ? err.message : String(err);
	const [first, ...rest] = message.split("\n");
	const waiting = rest
		.find((l) =>
			/^\s*-\s+waiting for (?:locator|frameLocator|getBy\w+)\(/.test(l),
		)
		?.trim()
		.replace(/^- /, "")
		.slice(0, 500);
	if (
		err instanceof Error &&
		err.name === "TimeoutError" &&
		(waiting ||
			Number(first.match(/Timeout (\d+)ms exceeded/)?.[1]) ===
				ACTION_TIMEOUT_MS)
	)
		return `${first}${waiting ? ` (${waiting})` : ""} Check the selector, e.g. log \`await page.locator(selector).count()\`, or pass { timeout } to a step that is slow on purpose.`;
	if (/require is not defined|dynamic import callback/.test(first))
		return `${first} Scripts can't import modules: they have page, context, shot and console. Read or write files with other tools.`;
	return first;
}

function imageSize(image: Buffer): [number, number] {
	if (image.length >= 24 && image.readUInt32BE(0) === 0x89504e47)
		return [image.readUInt32BE(16), image.readUInt32BE(20)];
	if (image.length >= 2 && image.readUInt16BE(0) === 0xffd8) {
		for (let offset = 2; offset + 8 < image.length; ) {
			if (image[offset] !== 0xff) break;
			const marker = image[offset + 1];
			if (marker === 0xff) {
				offset++;
				continue;
			}
			const length = image.readUInt16BE(offset + 2);
			if (length < 2) break;
			if (marker >= 0xc0 && marker <= 0xc2 && length >= 8)
				return [image.readUInt16BE(offset + 7), image.readUInt16BE(offset + 5)];
			offset += 2 + length;
		}
	}
	if (
		image.length >= 25 &&
		image.toString("ascii", 0, 4) === "RIFF" &&
		image.toString("ascii", 8, 12) === "WEBP"
	) {
		const chunk = image.toString("ascii", 12, 16);
		if (chunk === "VP8L") {
			const bits = image.readUInt32LE(21);
			return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
		}
		if (image.length >= 30 && chunk === "VP8 ")
			return [image.readUInt16LE(26) & 0x3fff, image.readUInt16LE(28) & 0x3fff];
		if (image.length >= 30 && chunk === "VP8X")
			return [image.readUIntLE(24, 3) + 1, image.readUIntLE(27, 3) + 1];
	}
	throw new Error("Couldn't read the screenshot dimensions.");
}

function catchRouteErrors(
	owner: Pick<Page, "route" | "unroute" | "unrouteAll">,
	reject: (error: unknown) => void,
): void {
	type Url = Parameters<Page["route"]>[0];
	type UrlMatcher = (url: URL) => boolean;
	type RouteHandler = Parameters<Page["route"]>[1];
	const matchers = new WeakMap<UrlMatcher, UrlMatcher>();
	const routes = new Set<{
		url: Url;
		handler: RouteHandler;
		guarded: RouteHandler;
		ignoreErrors: boolean;
	}>();
	const route = owner.route.bind(owner);
	const unroute = owner.unroute.bind(owner);
	const unrouteAll = owner.unrouteAll.bind(owner);
	owner.route = (url, handler, options) => {
		if (typeof url === "function") {
			const match = url;
			let guarded = matchers.get(match);
			if (!guarded) {
				guarded = (requestUrl) => {
					try {
						const matched = match(requestUrl);
						if (typeof matched === "boolean") return matched;
						void Promise.resolve(matched).catch(() => {});
						throw new TypeError(
							"Route URL matchers must return a boolean synchronously.",
						);
					} catch (error) {
						reject(error);
						return false;
					}
				};
				matchers.set(match, guarded);
			}
			url = guarded;
		}
		let remaining = options?.times ?? Number.MAX_SAFE_INTEGER;
		const guarded: RouteHandler = async (requestRoute, request) => {
			if (--remaining <= 0) routes.delete(registration);
			try {
				await handler(requestRoute, request);
			} catch (error) {
				if (registration.ignoreErrors) {
					await requestRoute.fallback().catch(() => {});
				} else {
					reject(error);
					await requestRoute.abort().catch(() => {});
				}
			}
		};
		const registration = { url, handler, guarded, ignoreErrors: false };
		routes.add(registration);
		return route(url, guarded, options);
	};
	owner.unroute = async (url, handler) => {
		if (typeof url === "function") url = matchers.get(url) ?? url;
		const matches = [...routes].filter(
			({ url: pattern, handler: original, guarded }) =>
				(!handler || handler === original || handler === guarded) &&
				(pattern === url ||
					(types.isRegExp(pattern) &&
						types.isRegExp(url) &&
						pattern.source === url.source &&
						pattern.flags === url.flags)),
		);
		for (const registration of matches) routes.delete(registration);
		if (!handler || !matches.length) return unroute(url, handler);
		await Promise.all(matches.map(({ guarded }) => unroute(url, guarded)));
	};
	owner.unrouteAll = (options) => {
		if (options?.behavior === "ignoreErrors") {
			for (const registration of routes) registration.ignoreErrors = true;
		}
		routes.clear();
		return unrouteAll(options);
	};
}

/**
 * Runs a compiled script on `page`. What it logs (its `console` is a local
 * one: the real one would write into pi's terminal UI) and returns comes back
 * as text, and each `shot()` as an image, taken once `settle` resolves, unless
 * a side is over `MAX_SIDE_PX`. `pausedMs` is the time spent in
 * `page.waitForTimeout`.
 */
export async function runScript(
	script: Script,
	page: Page,
	context: BrowserContext,
	settle: () => Promise<unknown> = async () => {},
	timeout = SCRIPT_TIMEOUT_MS,
): Promise<{ text: string; pngs: Buffer[]; pausedMs: number }> {
	const lines: string[] = [];
	const pngs: Buffer[] = [];
	page.setDefaultTimeout(ACTION_TIMEOUT_MS);
	page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
	let pausedMs = 0;
	const frame = page.mainFrame();
	const pause = frame.waitForTimeout.bind(frame);
	frame.waitForTimeout = (ms: number) => {
		pausedMs += ms;
		return pause(ms);
	};
	const log = (...args: unknown[]) => {
		lines.push(args.map(format).join(" "));
	};
	let shotCount = 0;
	const shot = async (selector?: string, options: ScreenshotOptions = {}) => {
		if (shotCount >= MAX_SHOTS)
			throw new Error(`shot() takes at most ${MAX_SHOTS} images per call.`);
		if (typeof options.scale === "number")
			throw new Error(
				"shot() takes no scale number: pass the tool's `scale` (1 or 2) instead.",
			);
		shotCount++;
		await settle();
		const target = selector ? page.locator(selector).first() : page;
		const image = await target.screenshot({
			caret: "hide",
			timeout: NAVIGATION_TIMEOUT_MS,
			...options,
		});
		const [width, height] = imageSize(image);
		if (Math.max(width, height) > MAX_SIDE_PX) {
			const saved = options.path
				? ` It was still saved to ${options.path}.`
				: "";
			log(
				`shot(${selector ? JSON.stringify(selector) : ""}) left out: it is ${width}x${height} px, over the ${MAX_SIDE_PX} px a model accepts.${saved} Crop to a smaller element, or pass { clip }.`,
			);
			return;
		}
		pngs.push(image);
	};
	// ponytail: the script runs in pi's own process, with the same reach as a
	// bash command. The timeout only stops the wait: work the script already
	// started carries on (the caller closing the browser ends page actions),
	// and a loop with no await blocks pi itself. Run it in a worker if that bites.
	const routeError = Promise.withResolvers<never>();
	const guardPage = (tab: Page) => catchRouteErrors(tab, routeError.reject);
	context.on("page", guardPage);
	for (const tab of context.pages()) guardPage(tab);
	catchRouteErrors(context, routeError.reject);
	let timer: NodeJS.Timeout | undefined;
	try {
		const result = await Promise.race([
			routeError.promise,
			script(page, context, shot, { log, info: log, warn: log, error: log }),
			new Promise((_, reject) => {
				timer = setTimeout(
					() =>
						reject(new Error(`script still running after ${timeout / 1000}s.`)),
					timeout,
				);
			}),
		]);
		if (result !== undefined) lines.push(format(result));
	} catch (err) {
		const logged = lines.length
			? `\nLogged before it failed:\n${tail(lines)}`
			: "";
		throw new Error(`script failed: ${explain(err)}${logged}`);
	} finally {
		context.off("page", guardPage);
		clearTimeout(timer);
	}
	return { text: tail(lines), pngs, pausedMs };
}
