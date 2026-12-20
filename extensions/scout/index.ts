/**
 * Scout and worker — delegate tasks to a fresh pi subprocess.
 *
 * `scout` investigates (no edit/write tool, mid-tier model). `worker` implements (all tools, the
 * parent's own model). Same spawn and session plumbing; `ROLES` holds what differs.
 *
 * Spawns `pi --print --model <model>` with the task: a mid-tier model on the parent's provider
 * (the parent's own model when none is configured, deepseek/deepseek-v4-flash with no parent model).
 * The child's session is saved to a temp file; we poll it in real-time and
 * forward each toolCall / toolResult as a `_subagent_tool_call` detail via
 * onUpdate so the ACP can render them prefixed with "↳" in the sidebar.
 * Only the final summary enters the parent context.
 *
 * Session file format (pi's own JSONL):
 *   assistant message: content blocks with type="toolCall", id, name, arguments
 *   tool result:       message with role="toolResult", toolCallId at message level
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { modelFor, SCOUT_MODEL_IDS } from "../shared/cheap-model.ts";
import { runChild } from "./child.ts";

const DEFAULT_MODEL = "deepseek/deepseek-v4-flash";
const POLL_MS = 300;
const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_TIMEOUT_MS = 1_200_000;

const SCOUT_SYSTEM =
	"You are a read-only subagent for investigation, codebase exploration, research and review. " +
	"Your only job is to answer the given task using the tools you have. " +
	"Do not edit, write or delete files, change git state, or run commands that change a system (kubectl apply/delete, SQL writes, deploys). " +
	"Write large tool output to a file under /tmp and read it with grep or a script instead of printing it. " +
	"Return findings as plain text, ≤15 lines unless the task asks for more. Lead with the answer. " +
	"Cite what you relied on (file:line, issue ID, pod, query) so the caller can spot-check it. " +
	"No preamble, no markdown headers, no follow-up suggestions. " +
	"When fetching GitHub Actions logs (e.g. `gh run view --log-failed`), always pipe through `head -200` " +
	"to keep the output bounded and avoid long downloads (e.g. `gh run view <id> --log-failed 2>&1 | head -200`).";

// Only used when the ocean-debug-tools extension is installed (not in the public export).
const SENTRY_SYSTEM =
	"Sentry: never use OR in queries — one search term per call. Omit project on sentry_search_* when cwd or the task text includes a mapped service path (auto-scoped). " +
	"At monorepo root with no path hint, pass project explicitly. For short issue IDs like FRONTEND-AG9, pass the project slug when you know it (e.g. frontend). Issue details include a Code: line from " +
	"sentry-project-mapping.yaml when the project is mapped.";

/** undefined when ocean-debug-tools is absent; otherwise the scope hint, "" when none applies. */
async function loadSentryScope(cwd: string, text: string) {
	let m: typeof import("../ocean-debug-tools/src/tools/sentry/mapping.ts");
	try {
		m = await import("../ocean-debug-tools/src/tools/sentry/mapping.ts");
	} catch {
		return undefined;
	}
	const { slugs, source } = m.resolveProjectsForContext({ cwd, text });
	if (slugs.length > 0) return m.formatSentryScopeHint(slugs, source);
	return m.isMonorepoRoot(cwd) ? m.formatMonorepoScopeHint() : "";
}

const WORKER_SYSTEM =
	"You are an implementation subagent. Make the change the task asks for in the working tree, and nothing beyond it. " +
	"Touch only the files and directories the task names; if the task needs more, stop and say so. " +
	"Another agent may be editing other files in this checkout at the same time. " +
	"Do not commit, push, open pull requests, or change anything outside this checkout. " +
	"Run the smallest check that proves the change (a test, a type check, a linter) and report its result. " +
	"Write large tool output to a file under /tmp and read it with grep or a script instead of printing it. " +
	"Return plain text, ≤15 lines: lead with whether the task is done, then files changed and the check you ran with its result. " +
	"Say plainly what you could not do or verify. No preamble, no markdown headers, no follow-up suggestions.";

type Role = {
	name: string;
	label: string;
	system: string;
	description: string;
	taskDescription: string;
	modelDescription: string;
	readOnly: boolean;
	closing: string;
};

type SessionEvent = {
	type: string;
	message?: {
		role: string;
		toolCallId?: string;
		content?: Array<{
			type: string;
			id?: string;
			name?: string;
			arguments?: unknown;
		}>;
	};
};

const SCOUT_DESCRIPTION =
	"Delegate read-only work to a subagent: a separate pi process on this machine, in the same repo, with the same dev tools, " +
	"on a cheaper mid-tier model of the same provider unless you pass `model`. " +
	"The subagent runs log and error-tracker searches, DB/metrics queries, code search, web research, etc. and returns only a " +
	"concise summary — raw tool output never enters this context. " +
	"It starts with none of this conversation, and it has no edit or write tool, but bash can still change things, so read-only is by instruction. " +
	"Not for tasks that require processing multi-MB rows or large query results: the " +
	"subagent has to ingest that output into its own context and will time out. For big " +
	"payloads, redirect the query to a file and parse it with a script instead.\n\n" +
	"Usage rules:\n" +
	"- One call = one question. Don't bundle multiple slow operations; split into parallel calls instead (several `scout` calls in one turn run concurrently).\n" +
	"- For multi-step reasoning, pass a stronger `model`; the default trades depth for cost.\n" +
	"- Frame the task as a question with a clear success condition, not a checklist of strategies (the subagent picks its own tools).\n" +
	"- One system per call (one namespace, one service). For 500s: the error tracker first, then logs only if the traceback is insufficient.\n" +
	"- Surface anomalies in the result even when the headline is positive (unexpected retry counts, error rates, timestamp gaps).\n" +
	'- For post-deploy verification: use the exact deploy timestamp as `start` (ISO 8601 to the minute, e.g. `"2026-06-12T11:24:00Z"`), not midnight of the deploy date — prevents mixing pre- and post-deploy data in the query window. Assume it takes ~10min to deploy a commit.';

const WORKER_DESCRIPTION =
	"Delegate an implementation task to a subagent: a separate pi process on this machine, in this same checkout, with every tool " +
	"(edit, write, bash, dev tools), on the same model as this session unless you pass `model`. " +
	"It edits files in place, runs a check, and returns a short report of what it changed; its tool output never enters this context. " +
	"It starts with none of this conversation. It does not commit, push or open pull requests: review `git diff` afterwards, then commit yourself.\n\n" +
	"Usage rules:\n" +
	"- Use it for a well-scoped change you can describe completely (a refactor, a mechanical migration, a test to add). Do a small edit yourself.\n" +
	"- Name the exact files or directories it may touch, the behaviour wanted, and the command that proves it works.\n" +
	"- It shares this checkout. Never run workers whose file scopes overlap, and don't edit those files yourself while one runs. " +
	"Workers on disjoint files can run in parallel in one turn. For overlapping or risky work, create a git worktree first and tell it to work there.\n" +
	"- For investigation without edits use `scout` instead.";

const ROLES: Role[] = [
	{
		name: "scout",
		label: "Scout",
		system: SCOUT_SYSTEM,
		description: SCOUT_DESCRIPTION,
		taskDescription:
			"What to investigate. Be specific: include selectors, namespaces, " +
			"time ranges, grep patterns, Sentry queries, etc. " +
			"The subagent starts fresh — include all context it needs.",
		modelDescription: `Model override, as provider/id. Defaults to a mid-tier model on the parent's provider (the parent's own model if none is configured, ${DEFAULT_MODEL} with no parent model).`,
		readOnly: true,
		closing:
			"Summarise findings in plain text (≤15 lines unless the task asks for more). Lead with the key finding. Cite your evidence. No suggestions.",
	},
	{
		name: "worker",
		label: "Worker",
		system: WORKER_SYSTEM,
		description: WORKER_DESCRIPTION,
		taskDescription:
			"What to implement. State the goal, the exact files or directories it may touch, " +
			"the conventions to follow and the command that proves it works. " +
			"The subagent starts fresh — include all context it needs.",
		modelDescription: `Model override, as provider/id. Defaults to the parent's own model (${DEFAULT_MODEL} with no parent model).`,
		readOnly: false,
		closing:
			"Report in plain text (≤15 lines): whether the task is done, the files you changed, and the check you ran with its result.",
	},
];

export default function (pi: ExtensionAPI) {
	if (process.env.SCOUT_CHILD === "true") return;

	for (const role of ROLES) registerRole(pi, role);
}

function registerRole(pi: ExtensionAPI, role: Role) {
	pi.registerTool({
		name: role.name,
		label: role.label,
		description: role.description,
		parameters: Type.Object({
			task: Type.String({ description: role.taskDescription }),
			model: Type.Optional(Type.String({ description: role.modelDescription })),
			timeoutMs: Type.Optional(
				Type.Number({
					description:
						`Wall-clock budget in ms before the subagent is killed. Default ${DEFAULT_TIMEOUT_MS} ` +
						`(${DEFAULT_TIMEOUT_MS / 1000}s), max ${MAX_TIMEOUT_MS} (${MAX_TIMEOUT_MS / 1000}s). ` +
						"Raise it for heavier tasks.",
				}),
			),
		}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const short =
				params.task.slice(0, 60) + (params.task.length > 60 ? "…" : "");

			onUpdate?.({
				content: [],
				details: { _label: `${role.label}: ${short}` },
			});

			const defaultModel = !ctx.model
				? undefined
				: role.readOnly
					? modelFor(ctx.model, ctx.modelRegistry, SCOUT_MODEL_IDS)
					: ctx.model;
			const model =
				params.model ??
				(defaultModel
					? `${defaultModel.provider}/${defaultModel.id}`
					: DEFAULT_MODEL);
			const timeoutMs = Math.min(
				MAX_TIMEOUT_MS,
				Math.max(1000, params.timeoutMs ?? DEFAULT_TIMEOUT_MS),
			);
			const sentry = await loadSentryScope(ctx.cwd, params.task);
			const system =
				sentry === undefined
					? role.system
					: [
							role.system + (role.name === "scout" ? ` ${SENTRY_SYSTEM}` : ""),
							sentry,
						]
							.filter(Boolean)
							.join("\n\n");
			// Must live in ~/.pi/agent/sessions/ (flat, not a subdir) — pi requires
			// its session files to be in the sessions root or it hangs on tool use.
			// Include the parent session ID in the filename so subagent runs are
			// traceable: find all subagents for a session with
			//   ls ~/.pi/agent/sessions/{scout,worker}-<parentSessionId>-*
			const parentSessionId = ctx.sessionManager.getSessionId();
			const sessionPath = join(
				homedir(),
				".pi",
				"agent",
				"sessions",
				`${role.name}-${parentSessionId}-${randomUUID().slice(0, 8)}.jsonl`,
			);

			// Write a breadcrumb into the parent session so the subagent run is
			// discoverable when debugging (type="custom", customType="subagent_session").
			pi.appendEntry("subagent_session", {
				sessionFile: sessionPath,
				parentSessionId,
				toolCallId,
				task: params.task,
				model,
				startedAt: new Date().toISOString(),
			});
			let linesRead = 0;

			const childPrompt = [params.task, "", "---", role.closing].join("\n");

			const args = [
				"--print",
				"--session",
				sessionPath,
				...(role.readOnly
					? ["--thinking", "off", "--exclude-tools", "edit,write"]
					: []),
				"--model",
				model,
				"--append-system-prompt",
				system,
				childPrompt,
			];

			// Poll the session JSONL for new tool calls and relay them to ACP.
			const pollSession = async () => {
				try {
					const raw = await readFile(sessionPath, "utf8");
					const allLines = raw.split("\n");
					let processed = 0;

					for (const line of allLines.slice(linesRead)) {
						if (!line.trim()) {
							processed++;
							continue;
						}

						let event: SessionEvent;
						try {
							event = JSON.parse(line) as SessionEvent;
							processed++;
						} catch {
							break; // incomplete line — retry next poll
						}

						if (event.type !== "message" || !event.message) continue;
						const { role, content = [], toolCallId } = event.message;

						if (role === "assistant") {
							// toolCall blocks: { type: "toolCall", id, name, arguments }
							for (const block of content) {
								if (block.type === "toolCall" && block.id && block.name) {
									onUpdate?.({
										content: [],
										details: {
											_subagent_tool_call: {
												id: block.id,
												name: block.name,
												args: block.arguments ?? {},
												status: "in_progress",
											},
										},
									});
								}
							}
						} else if (role === "toolResult" && toolCallId) {
							// tool result: toolCallId lives at the message level
							onUpdate?.({
								content: [],
								details: {
									_subagent_tool_call: {
										id: toolCallId,
										status: "completed",
									},
								},
							});
						}
					}

					linesRead += processed;
				} catch {
					// File doesn't exist yet — ignore
				}
			};

			return runChild({
				args,
				env: {
					...process.env,
					SCOUT_CHILD: "true",
					PI_CACHE_RETENTION: "short",
				},
				timeoutMs,
				signal,
				sessionPath,
				role,
				poll: pollSession,
				pollMs: POLL_MS,
				onStdout: (text) =>
					onUpdate?.({
						content: [{ type: "text", text }],
						details: { _label: `${role.label}: ${short}` },
					}),
			});
		},
	});
}
