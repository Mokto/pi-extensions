import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { deliverAndWait } from "../shared/deliver.ts";

const execFileAsync = promisify(execFile);

// Run git and return stdout+stderr. Never throws — caller checks hasConflicts.
async function git(
	args: string[],
	cwd: string,
): Promise<{ out: string; failed: boolean }> {
	try {
		const { stdout, stderr } = await execFileAsync("git", args, { cwd });
		return { out: (stdout + stderr).trim(), failed: false };
	} catch (e: unknown) {
		const err = e as { stdout?: string; stderr?: string };
		return {
			out: ((err.stdout ?? "") + (err.stderr ?? "")).trim(),
			failed: true,
		};
	}
}

export default function syncMain(pi: ExtensionAPI): void {
	pi.registerCommand("sync-main", {
		description:
			"Fetch and merge origin/main into the current branch. Hands off to the agent if there are conflicts.",
		handler: async (_args, ctx) => {
			const cwd = process.cwd();

			// ── Step 1: git fetch ───────────────────────────────────────────────
			ctx.ui.notify("git fetch…", "info");
			const fetch = await git(["fetch"], cwd);
			if (fetch.failed) {
				const msg = `/sync-main: git fetch failed\n\`\`\`\n${fetch.out}\n\`\`\``;
				ctx.ui.notify("git fetch failed — see agent for details", "error");
				await deliverAndWait(pi, ctx, msg);
				return;
			}

			// ── Get current branch for context messages ─────────────────────────
			const { out: branch } = await git(
				["rev-parse", "--abbrev-ref", "HEAD"],
				cwd,
			);

			// Snapshot HEAD before merging so a clean merge can report exactly
			// what landed — otherwise the agent has no way to know later why
			// its branch is suddenly "ahead" of what it last committed.
			const { out: preMergeHead } = await git(["rev-parse", "HEAD"], cwd);

			// ── Step 2: git merge origin/main ───────────────────────────────────
			ctx.ui.notify("git merge origin/main…", "info");
			const merge = await git(["merge", "origin/main"], cwd);

			if (!merge.failed) {
				ctx.ui.notify(`✅ Merged origin/main into ${branch}`, "info");

				// Compare HEAD rather than string-matching merge.out for "already up
				// to date" — that message is Git's own English/locale-dependent text.
				const { out: postMergeHead } = await git(["rev-parse", "HEAD"], cwd);
				if (postMergeHead === preMergeHead) {
					return; // nothing landed — no need to tell the agent anything
				}

				// Inject a record into the session so the agent isn't blindsided by
				// a merge commit it didn't make (e.g. a later `git log`/reflog check).
				const { out: log } = await git(
					["log", "--oneline", `${preMergeHead}..HEAD`],
					cwd,
				);
				// Cap the list — a branch that hasn't synced in a while can pull in
				// dozens of commits, and the agent only needs "these landed, not by
				// you," not the full roll call.
				const logLines = log.split("\n").filter(Boolean);
				const MAX_LOG_LINES = 20;
				const logSummary =
					logLines.length > MAX_LOG_LINES
						? [
								...logLines.slice(0, MAX_LOG_LINES),
								`… and ${logLines.length - MAX_LOG_LINES} more`,
							].join("\n")
						: log || "(no output)";
				pi.sendMessage(
					{
						customType: "sync-main",
						display: true,
						content: [
							`\`/sync-main\` merged \`origin/main\` into \`${branch}\` (no conflicts). This wasn't a commit you made.`,
							"",
							"**Commits brought in:**",
							"```",
							logSummary,
							"```",
						].join("\n"),
					},
					{ triggerTurn: false, deliverAs: "nextTurn" },
				);
				return;
			}

			const mergeHead = await git(
				["rev-parse", "-q", "--verify", "MERGE_HEAD"],
				cwd,
			);
			if (mergeHead.failed) {
				ctx.ui.notify(
					"Couldn't merge origin/main. Git stopped before merging; see the agent for details.",
					"error",
				);
				await deliverAndWait(
					pi,
					ctx,
					`\`/sync-main\` couldn't merge \`origin/main\` into \`${branch}\`: git stopped before starting the merge, so there is nothing to continue. Tell the user why, from the output below, and what would let the merge run; don't change or discard their work to get it through.\n\n\`\`\`\n${merge.out || "(no output)"}\n\`\`\``,
				);
				return;
			}

			// ── Conflicts — hand off to agent ───────────────────────────────────
			const { out: statusOut } = await git(["status", "--short"], cwd);

			const message = [
				`Finish the merge of \`origin/main\` into \`${branch}\` that \`/sync-main\` started: it stopped on conflicts, and conflict markers are in the files below.`,
				"Fix every conflict, stage the resolved files, then complete the merge with `git merge --continue`.",
				"",
				"**Conflicted status:**",
				"```",
				statusOut || "(no output)",
				"```",
				merge.out ? `\n**Merge output:**\n\`\`\`\n${merge.out}\n\`\`\`` : "",
			]
				.join("\n")
				.trimEnd();

			ctx.ui.notify("Conflicts detected — handing off to the agent", "info");
			await deliverAndWait(pi, ctx, message);
		},
	});
}
