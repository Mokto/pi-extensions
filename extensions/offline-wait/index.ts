import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isOnline, waitUntilOnline } from "./online.ts";

const STATUS_KEY = "offline-wait";

export default function (pi: ExtensionAPI) {
	// Only check after a failed request, so normal requests pay nothing.
	let lastRequestFailed = false;

	pi.on("message_end", async (event) => {
		if (event.message.role === "assistant")
			lastRequestFailed = event.message.stopReason === "error";
	});

	// pi awaits `context` before every model request, retries included, for every provider.
	pi.on("context", async (_event, ctx) => {
		if (!lastRequestFailed) return;
		let waited = false;
		const online = await waitUntilOnline(isOnline, {
			signal: ctx.signal,
			intervalMs: 10_000,
			onWait: (offlineMs) => {
				if (!waited) {
					waited = true;
					ctx.ui.notify(
						"No internet connection. The reply continues once you're back online.",
						"warning",
					);
				}
				// Also keeps pi-acp's turn watchdog alive: any event from pi resets it.
				ctx.ui.setStatus(
					STATUS_KEY,
					`offline ${Math.floor(offlineMs / 60_000)} min`,
				);
			},
		});
		if (!waited) return;
		ctx.ui.setStatus(STATUS_KEY, undefined);
		if (online) ctx.ui.notify("Back online. Continuing the reply.", "info");
	});
}
