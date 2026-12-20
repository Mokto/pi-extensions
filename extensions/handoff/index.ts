import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PROMPT_PATH = join(
	dirname(fileURLToPath(import.meta.url)),
	"handoff-prompt.md",
);
const SESSIONS_DIR = join(homedir(), ".pi", "agent", "sessions");
const TIMEOUT_MS = 600_000;

function stamp(): string {
	return new Date()
		.toISOString()
		.replace(/[-:]/g, "")
		.replace("T", "-")
		.slice(0, 15);
}

function runChild(
	args: string[],
	signal: AbortSignal | undefined,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		const child = spawn("pi", args, {
			// 5-minute cache for short-lived children: see AGENTS.md#spawning-pi-subprocesses.
			env: {
				...process.env,
				HANDOFF_CHILD: "true",
				PI_CACHE_RETENTION: "short",
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (c: Buffer) => {
			stdout += c;
		});
		child.stderr.on("data", (c: Buffer) => {
			stderr += c;
		});
		const kill = () => child.kill("SIGTERM");
		const timer = setTimeout(kill, TIMEOUT_MS);
		signal?.addEventListener("abort", kill);
		child.on("error", (e) => {
			clearTimeout(timer);
			resolve({ code: -1, stdout, stderr: e.message });
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code, stdout, stderr });
		});
	});
}

export default function handoff(pi: ExtensionAPI): void {
	if (process.env.HANDOFF_CHILD === "true") return;

	pi.registerCommand("handoff", {
		description:
			"Write a prompt for a fresh agent in a subagent forked from this session; the session itself stays unchanged",
		handler: async (args, ctx) => {
			const parentFile = ctx.sessionManager.getSessionFile();
			if (!parentFile || !ctx.model) {
				ctx.ui.notify(
					"Couldn't write a handoff. This session isn't saved yet or has no model.",
					"error",
				);
				return;
			}
			const focus =
				args.trim() ||
				"Continue the work from this conversation. Infer the goal from it.";
			const model = `${ctx.model.provider}/${ctx.model.id}`;
			const parentSessionId = ctx.sessionManager.getSessionId();
			const sessionId = `handoff-${parentSessionId}-${randomUUID().slice(0, 8)}`;

			// pi names a forked session file <timestamp>_<id>.jsonl, so the breadcrumb
			// records the id: ls ~/.pi/agent/sessions/*_handoff-<parentSessionId>-*
			pi.appendEntry("subagent_session", {
				sessionId,
				sessionDir: SESSIONS_DIR,
				parentSessionId,
				task: focus,
				model,
				startedAt: new Date().toISOString(),
			});
			ctx.ui.setStatus("handoff", "Writing handoff prompt…");

			const template = await readFile(PROMPT_PATH, "utf8");
			// --no-approve: a trusted repo's project extensions (platform's
			// validate-on-stop) would otherwise run in the child and can rewrite files.
			const { code, stdout, stderr } = await runChild(
				[
					"--print",
					"--no-approve",
					"--fork",
					parentFile,
					"--session-id",
					sessionId,
					"--session-dir",
					SESSIONS_DIR,
					"--model",
					model,
					"--thinking",
					ctx.thinkingLevel,
					template.replace("{FOCUS}", focus),
				],
				ctx.signal,
			);
			ctx.ui.setStatus("handoff", undefined);

			const prompt = stdout.trim();
			if (code !== 0 || !prompt) {
				const detail = stderr.trim().split("\n").slice(-5).join("\n");
				ctx.ui.notify(
					`Couldn't write the handoff prompt. The subagent exited with code ${code}.${detail ? `\n\n${detail}` : ""}`,
					"error",
				);
				return;
			}

			const path = join(tmpdir(), `handoff-${stamp()}.md`);
			await writeFile(path, `${prompt}\n`);
			const copied =
				process.platform === "darwin" &&
				(await new Promise<boolean>((resolve) => {
					const p = execFile("pbcopy", (e) => resolve(!e));
					p.stdin?.end(prompt);
				}));
			const fence = "`".repeat(
				Math.max(3, ...(prompt.match(/`+/g) ?? []).map((m) => m.length + 1)),
			);
			// Shown in chat only: notify text never enters the model's context.
			ctx.ui.notify(
				`Handoff prompt ready. ${copied ? "Copied to the clipboard and saved" : "Saved"} to [${path}](${path}).\n\n${fence}text\n${prompt}\n${fence}`,
				"info",
			);
		},
	});
}
