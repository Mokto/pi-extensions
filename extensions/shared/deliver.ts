import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const POLL_MS = 50;

/**
 * Send a user message from a command handler and resolve once the agent run
 * it triggers has finished. pi-acp ends the Zed turn (and its spinner) when
 * the handler returns, so returning early leaves the agent running unseen.
 *
 * pi.sendUserMessage() is fire-and-forget, and prompt() awaits input hooks,
 * auth, a possible compaction and before_agent_start before the run is
 * active — so waitForIdle() straight away sees idle and returns. Waiting for
 * agent_start first closes that window. If prompt() throws (reported via
 * emitError, never to us) no run starts, so give up once the session has sat
 * idle for startTimeoutMs; compaction isn't idle, so it doesn't count.
 */
export async function deliverAndWait(
	pi: Pick<ExtensionAPI, "on" | "sendUserMessage">,
	ctx: { isIdle(): boolean; waitForIdle(): Promise<void> },
	message: string,
	startTimeoutMs = 30_000,
): Promise<void> {
	let started = false;
	const off = pi.on("agent_start", () => {
		started = true;
	});
	try {
		pi.sendUserMessage(message);
		let idleSince = Date.now();
		while (!started) {
			await new Promise((r) => setTimeout(r, POLL_MS));
			if (!ctx.isIdle()) idleSince = Date.now();
			else if (Date.now() - idleSince >= startTimeoutMs) return;
		}
	} finally {
		off();
	}
	await ctx.waitForIdle();
}
