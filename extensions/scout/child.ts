import { spawn } from "node:child_process";
import { salvageSessionText } from "../shared/session.ts";

export type ChildResult = {
	content: Array<{ type: "text"; text: string }>;
	isError?: boolean;
};

/**
 * Runs `pi` and turns how it ended into a tool result. Any way of not
 * finishing (non-zero exit, kill, abort, timeout, no output) is `isError`, so
 * the parent never reads "Scout failed: ..." as a finding; partial findings
 * from the child's session stay in the text.
 */
export function runChild(o: {
	args: string[];
	env: NodeJS.ProcessEnv;
	timeoutMs: number;
	signal?: AbortSignal;
	sessionPath: string;
	role: { name: string; label: string };
	poll: () => Promise<void>;
	pollMs: number;
	onStdout?: (text: string) => void;
}): Promise<ChildResult> {
	const { role, signal } = o;
	return new Promise((resolve) => {
		const chunks: string[] = [];
		let done = false;
		// Why the child died, if we killed it. Lets us fail loud with a
		// reason instead of a bare "exited 143" (see issue #3380).
		let killReason: string | null = null;

		const child = spawn("pi", o.args, {
			// 5-minute cache for short-lived children: see AGENTS.md#spawning-pi-subprocesses.
			env: o.env,
			stdio: ["ignore", "pipe", "pipe"],
		});

		const pollTimer = setInterval(o.poll, o.pollMs);

		const hardTimeout = setTimeout(() => {
			if (!done) {
				killReason = `wall-clock timeout (${Math.round(
					o.timeoutMs / 1000,
				)}s) — raise timeoutMs, or the task is too large for a subagent (process big rows via file redirect instead)`;
				child.kill("SIGTERM");
			}
		}, o.timeoutMs);

		child.stdout.on("data", (chunk: Buffer) => {
			chunks.push(chunk.toString());
			o.onStdout?.(chunks.join(""));
		});

		child.stderr.on("data", () => {});

		const onAbort = () => {
			if (!done) {
				killReason = "aborted by caller";
				child.kill("SIGTERM");
			}
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) onAbort();

		child.on("close", async (code, sig) => {
			done = true;
			clearTimeout(hardTimeout);
			clearInterval(pollTimer);
			signal?.removeEventListener("abort", onAbort);
			await o.poll(); // final flush

			let output = chunks.join("").trim();
			let failed = code !== 0;
			if (code !== 0) {
				const salvaged = await salvageSessionText(o.sessionPath);
				if (salvaged && !output.includes(salvaged)) {
					output = output
						? `${output}\n\n--- partial findings ---\n${salvaged}`
						: salvaged;
				}
				// Build a legible exit reason. SIGTERM with no killReason of
				// our own means an external kill (e.g. OOM from oversized
				// tool output) — the classic exit 143.
				let reason = killReason;
				if (!reason && sig) {
					reason =
						sig === "SIGTERM" || sig === "SIGKILL"
							? `killed (${sig}) by the OS — likely out of memory from oversized tool output; have the subagent spill large results to a file and parse them`
							: `killed by signal ${sig}`;
				}
				const exitLine = reason
					? `${role.label} failed: ${reason}.`
					: `${role.label} exited ${code}.`;
				if (!output) {
					output = exitLine;
				} else if (
					!output.startsWith(`${role.label} exited`) &&
					!output.startsWith(`${role.label} failed`)
				) {
					output = `${exitLine}\n\n${output}`;
				}
			} else if (!output) {
				output = `${role.label} returned no output.`;
				failed = true;
			}

			// Session file is intentionally kept on disk for post-hoc debugging.
			// Find via the `subagent_session` entry in the parent session, or:
			//   ls ~/.pi/agent/sessions/{scout,worker}-<parentSessionId>-*
			resolve({
				content: [{ type: "text", text: output }],
				...(failed && { isError: true }),
			});
		});

		child.on("error", (err) => {
			done = true;
			clearTimeout(hardTimeout);
			clearInterval(pollTimer);
			signal?.removeEventListener("abort", onAbort);
			resolve({
				content: [
					{
						type: "text",
						text: `Failed to spawn ${role.name}: ${err.message}. Is 'pi' on PATH?`,
					},
				],
				isError: true,
			});
		});
	});
}
