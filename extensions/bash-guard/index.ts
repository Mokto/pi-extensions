import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { crossBranchPush } from "./git-push.ts";
import { rewritePythonSyntaxCheck } from "./python-syntax.ts";
import { blocksSshAdd } from "./ssh-add.ts";

/**
 * Intercepts wide `find` commands that would scan the entire home directory
 * (or other large roots) and injects prune guards for heavy directories.
 *
 * Without this, `find /Users/alice -name "*.jsonl"` silently crawls all of
 * node_modules / .venv / target / etc. and hits the bash timeout (~2 min),
 * causing the ACP session to abort.
 *
 * The hook rewrites the find command in place — no tokens are wasted on an
 * error message, and the result is still useful.
 *
 * If the model explicitly mentions a heavy dir in the find expression (e.g.
 * searching inside node_modules intentionally), we leave it alone.
 */

// Dirs that make a wide find catastrophically slow.
const HEAVY_DIRS = [
	"node_modules",
	".venv",
	"venv",
	"target",
	".git",
	"dist",
	".next",
	".svelte-kit",
	".turbo",
	"__pycache__",
	".cache",
];

// find \( -name "node_modules" -o -name ".venv" -o … \) -prune -o
const PRUNE_CLAUSE = `\\( ${HEAVY_DIRS.map((d) => `-name "${d}"`).join(" -o ")} \\) -prune -o`;

// Capture `find <path>` where path is everything up to the first whitespace / shell operator.
const FIND_CMD_RE = /\bfind\s+([^\s;|&<>"'\\]+)/g;

/**
 * Matches `cat <single-file>` with no flags and no shell operators.
 * Groups:
 *   [1] the file path (quoted or bare)
 *
 * Does NOT match:
 *   cat -n file       (flag)
 *   cat file1 file2   (multiple files)
 *   cat file | grep … (pipe — shell operator breaks the $-anchor)
 *   cat file >> out   (redirect)
 */
const CAT_SINGLE_FILE_RE = /^\s*cat\s+((?!-)(?:'[^']+'|"[^"]+"|\S+))\s*$/;

/**
 * Returns true if the path looks like a large root worth guarding:
 *  - ~  $HOME  (bare home)
 *  - ~/foo  $HOME/foo  (one level below home shorthand)
 *  - /Users/<name>  /home/<name>  (home dir itself)
 *  - /Users/<name>/<direct-child>  (e.g. /Users/alice/work)
 *
 * Deeper paths (e.g. /Users/alice/work/app7/backend) are
 * specific enough that the caller probably knows what they want.
 */
function isLargeRoot(path: string): boolean {
	// Bare home shorthands
	// biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell variable syntax, not a JS template
	if (path === "~" || path === "$HOME" || path === "${HOME}") return true;

	// One level below home shorthand: ~/foo, $HOME/foo, ${HOME}/foo
	if (/^(?:~|\$(?:HOME|\{HOME\}))\/[^/]+$/.test(path)) return true;

	// /Users/<name> or /Users/<name>/<one-direct-child>  (but not deeper)
	if (/^\/(?:Users|home)\/[^/]+(?:\/[^/]+)?$/.test(path)) return true;

	return false;
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		const tools = pi.getActiveTools();
		if (tools.includes("process") && (!ctx.hasUI || !tools.includes("bash"))) {
			pi.setActiveTools(tools.filter((tool) => tool !== "process"));
		}
	});

	pi.on("tool_call", (event) => {
		if (
			event.toolName !== "bash" &&
			!(event.toolName === "process" && event.input.action === "start")
		)
			return;

		const { command } = event.input;
		if (typeof command !== "string") return;

		// ── cat → read interceptor ──────────────────────────────────────────
		// Redirect bare `cat <file>` to the native read tool, which is
		// truncation-safe and marks the file as in-context (reducing re-reads).
		const catMatch = command.match(CAT_SINGLE_FILE_RE);
		if (catMatch) {
			const filePath = catMatch[1];
			event.input.command = `echo "⚠ bash-guard: use the read tool instead of cat — it is truncation-safe and tracks the file as already in context.\n  read({ path: ${filePath} })" >&2; exit 1`;
			return;
		}

		// ── ssh-add guard ───────────────────────────────────────────────────
		if (blocksSshAdd(command)) {
			event.input.command = `echo "⚠ bash-guard: ssh-add is not allowed — 1Password's SSH agent is built-in and handles signing automatically. Do not run ssh-agent/ssh-add; if git push or a signed commit fails with a publickey error, that's a 1Password agent/app issue (check it's unlocked and the SSH agent is enabled), not a missing key." >&2; exit 1`;
			return;
		}

		// ── cross-branch push guard ─────────────────────────────────────────
		const refspec = crossBranchPush(command);
		if (refspec) {
			const msg = `⚠ bash-guard: blocked "git push ... ${refspec}". Pushing commits under another branch name can land a stacked PR's commits in its base branch, and GitHub then marks that PR merged for good. Check out the branch and push it by its own name (git push origin <branch>), as its own command, not alongside a checkout. If publishing under a different name is really intended, ask the user to run it.`;
			event.input.command = `echo '${msg.replaceAll("'", "'\\''")}' >&2; exit 1`;
			return;
		}

		// ── python syntax-check → uv run python ─────────────────────────────
		event.input.command = rewritePythonSyntaxCheck(command);
		const guarded = event.input.command;

		// ── find-root guard ─────────────────────────────────────────────────
		if (!FIND_CMD_RE.test(guarded)) return;
		FIND_CMD_RE.lastIndex = 0;

		event.input.command = guarded.replace(
			FIND_CMD_RE,
			(match, root: string, offset: number) => {
				if (!isLargeRoot(root)) return match;

				// Grab this find's arguments up to the next shell boundary so we
				// can check for intentional heavy-dir references.
				const tail = guarded.slice(offset + match.length).split(/[|;&\n]/)[0];
				if (HEAVY_DIRS.some((dir) => tail.includes(dir))) return match;

				return `find ${root} ${PRUNE_CLAUSE}`;
			},
		);
	});
}
