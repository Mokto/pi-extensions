import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	createBashToolDefinition,
	getShellConfig,
} from "@earendil-works/pi-coding-agent";
import { type Adoption, execWithHandoff } from "./exec.ts";
import { LIST_STATUS_KEY, STATUS_KEY, trackJobs } from "./jobs-status.ts";

// 0 turns the handoff off.
const THRESHOLD_S = Number(process.env.PI_BASH_BACKGROUND_SECONDS ?? 30);
const ADOPT_CHANNEL = "processes:command:adopt";
// pi-processes answers on the same tick; no reply means the channel is gone.
const ADOPT_REPLY_MS = 2000;

/**
 * Overrides `bash` so a command still running after THRESHOLD_S moves into
 * the pi-processes manager (its adopt channel) instead of holding the turn.
 * The agent gets the output so far, and the process's exit wakes it. If the
 * manager is missing or doesn't reply, the command just keeps running in the
 * foreground.
 */
export default function (pi: ExtensionAPI) {
	const handoffActive = () =>
		THRESHOLD_S > 0 && pi.getActiveTools().includes("process");

	let stopTracking: (() => void) | undefined;
	pi.on("session_start", (_event, ctx) => {
		stopTracking?.();
		stopTracking = trackJobs(
			pi.events,
			(text) => ctx.ui.setStatus(STATUS_KEY, text),
			{ setList: (text) => ctx.ui.setStatus(LIST_STATUS_KEY, text) },
		);
	});
	pi.on("session_shutdown", () => stopTracking?.());

	pi.on("before_agent_start", (event) => {
		if (!handoffActive()) return;
		event.systemPromptOptions.sections.bash_background = `A bash command still running after ${THRESHOLD_S} s moves to a background process on its own: you get its output so far, and its exit wakes you. Do other work or end your turn. Sleeping or polling for it holds the turn, so you can't be steered and its output stays hidden.`;
	});

	const adopt = (a: Adoption) =>
		new Promise<string | null>((resolve) => {
			const timer = setTimeout(() => resolve(null), ADOPT_REPLY_MS);
			pi.events.emit(ADOPT_CHANNEL, {
				name: a.command.replace(/\s+/g, " ").slice(0, 40),
				command: a.command,
				cwd: a.cwd,
				child: a.child,
				initialStdout: a.stdout,
				initialStderr: a.stderr,
				startTime: a.startTime,
				reply: (r: { ok: boolean; info?: { id: string } }) => {
					clearTimeout(timer);
					resolve(r.ok && r.info ? r.info.id : null);
				},
			});
		});

	const base = createBashToolDefinition(process.cwd());
	pi.registerTool({
		...base,
		async execute(id, params, signal, onUpdate, ctx) {
			// Calls a codemode script makes get ids `<parent>/<n>`; a script needs
			// the real result, not a handoff.
			const handoff = handoffActive() && !id.includes("/");
			let handoffId: string | undefined;
			const tool = createBashToolDefinition(ctx?.cwd ?? process.cwd(), {
				operations: {
					exec: async (command, cwd, opts) => {
						const r = await execWithHandoff(
							{
								shell: getShellConfig(),
								thresholdMs: handoff
									? THRESHOLD_S * 1000
									: Number.POSITIVE_INFINITY,
								adopt,
								onBackgroundTimeout: (pid, seconds) =>
									pi.sendMessage(
										{
											customType: "bash-background:timeout",
											content: `Background process ${pid} hit the ${seconds} s timeout you set on its bash call and was killed.`,
											display: true,
										},
										{ triggerTurn: true, deliverAs: "steer" },
									),
							},
							command,
							cwd,
							opts,
						);
						handoffId = r.handoffId;
						return { exitCode: r.exitCode };
					},
				},
			});
			const result = await tool.execute(id, params, signal, onUpdate, ctx);
			if (!handoffId) return result;
			const text = (
				result.content.find((c) => c.type === "text")?.text ?? ""
			).trimEnd();
			const notice = `[Still running after ${THRESHOLD_S} s, so it moved to background process ${handoffId}. Its exit will wake you with the status. Do other work or end your turn; don't sleep or poll. Use the process tool (output, stop) with id ${handoffId} to inspect or kill it.]`;
			return {
				...result,
				content: [
					{ type: "text", text: `${text}${text ? "\n\n" : ""}${notice}` },
				],
			};
		},
	});
}
