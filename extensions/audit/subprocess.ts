/**
 * Low-level `pi --print` subprocess dispatch — spawn, timeout, kill on abort
 * — plus parsing the fenced JSON block every lens/synthesis subprocess is
 * instructed to return as its final output. Shared by lens.ts (runLens) and
 * pipeline.ts (runSynthesis); neither of those two callers cares how the
 * child process itself is managed, only that it eventually resolves to text
 * or a reason it didn't.
 *
 * Dispatch mechanism mirrors ../scout/index.ts (spawn, timeout, kill on
 * abort) — deliberately not shared code with scout, since scout's version
 * also does live tool-call polling/relay for long investigations, which
 * these short, structured, read-only lens/synthesis runs don't need.
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { EXT_DIR, READ_ONLY_TOOLS } from "./constants.ts";

// The child process reads a diff this pipeline's own threat model treats as
// potentially adversarial (see _shared.md) — it gets only what it actually
// needs to run `pi` itself, not whatever else happens to be sitting in the
// parent's shell (cloud credentials, CI tokens, other providers' keys). `HOME`
// covers the common case: pi's own auth token lives in `~/.pi/agent/auth.json`,
// so the child re-authenticates from that file, not from an env var. If you're
// instead relying on an env-var-based API key override (`pi --api-key`, or a
// provider's own *_API_KEY var) rather than the default OAuth flow, add that
// specific variable here explicitly — don't widen this to a pattern match,
// that reintroduces exactly the blanket-forwarding this exists to avoid.
const CHILD_ENV_ALLOWLIST = [
	"PATH",
	"HOME",
	"SHELL",
	"TMPDIR",
	"LANG",
	"LC_ALL",
	"PNPM_HOME",
];

function childEnv(inputFiles: string[]): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		AUDIT_LENS_CHILD: "true",
		AUDIT_INPUT_FILES: JSON.stringify(inputFiles),
	};
	for (const key of CHILD_ENV_ALLOWLIST) {
		if (process.env[key] !== undefined) env[key] = process.env[key];
	}
	return env;
}

// ponytail: a prompt this size is a prompt-assembly bug (something bulky got
// inlined that should have been a file path). Fail loudly here. Ceiling: also
// stays under input-guard's 32k one-marker threshold so a stray TUI line in a
// huge blob cannot silently rewrite the lens prompt.
const MAX_PROMPT_CHARS = 30_000;

// pi --thinking levels — must track what `pi --help` accepts.
export type ThinkingLevel =
	| "off"
	| "minimal"
	| "low"
	| "medium"
	| "high"
	| "xhigh"
	| "max";

export interface SubprocessResult {
	ok: boolean;
	text: string;
	reason?: string;
}

/** The `pi --print` argument vector — pure so the arg wiring is testable without a spawn.
 *
 * Lens/synthesis children inherit `AUDIT_LENS_CHILD=true` (see childEnv) so
 * project-local hooks like `.pi/extensions/validate-on-stop.ts` can no-op.
 * We intentionally do *not* pass `--no-extensions`: that flag also skips
 * installed packages (e.g. pi-cursor-sdk), which breaks cursor/* models and
 * can change Anthropic auth routing for native models. */
export function buildPiArgs(opts: {
	sessionPath: string;
	thinking?: ThinkingLevel;
	model: string;
	systemPrompt: string;
	prompt: string;
}): string[] {
	return [
		"--print",
		"--no-approve",
		"--no-context-files",
		"--no-skills",
		"--no-mcp",
		"--extension",
		join(EXT_DIR, "review-tools.ts"),
		"--session",
		opts.sessionPath,
		"--thinking",
		opts.thinking ?? "off",
		"--model",
		opts.model,
		"--tools",
		READ_ONLY_TOOLS,
		"--append-system-prompt",
		opts.systemPrompt,
		opts.prompt,
	];
}

export async function runPiSubprocess(opts: {
	prompt: string;
	systemPrompt: string;
	model: string;
	inputFiles: string[];
	timeoutMs: number;
	sessionPath: string;
	cwd: string;
	signal?: AbortSignal;
	/** Breadcrumb the spawn into the parent session, matching ../scout's
	 * convention (type="custom", customType="subagent_session") — so a
	 * misbehaving lens/synthesis subprocess is discoverable via the same
	 * documented grep procedure as any other subagent, not just by knowing
	 * this extension's own session-naming scheme in advance. */
	pi?: ExtensionAPI;
	parentSessionId?: string;
	task?: string;
	/** Defaults to "off". Callers pick per subprocess (see lensRun, runSynthesis). */
	thinking?: ThinkingLevel;
}): Promise<SubprocessResult> {
	if (opts.prompt.length > MAX_PROMPT_CHARS) {
		return {
			ok: false,
			text: "",
			reason:
				`prompt is ${opts.prompt.length.toLocaleString()} chars, over the ` +
				`${MAX_PROMPT_CHARS.toLocaleString()}-char dispatch limit. Pass bulky content ` +
				`(diff/Biome) as file paths the subprocess reads, not inlined text.`,
		};
	}
	// Best-effort: a debugging breadcrumb throwing (e.g. a session-journal
	// write failure, unrelated to auditing at all) must never take down the
	// actual lens/synthesis dispatch it's merely annotating.
	try {
		opts.pi?.appendEntry("subagent_session", {
			sessionFile: opts.sessionPath,
			parentSessionId: opts.parentSessionId,
			task: opts.task,
			model: opts.model,
			startedAt: new Date().toISOString(),
		});
	} catch {}

	const args = buildPiArgs(opts);

	return new Promise((resolve) => {
		const chunks: string[] = [];
		let done = false;
		let killReason: string | null = null;

		const child = spawn("pi", args, {
			cwd: opts.cwd,
			env: childEnv(opts.inputFiles),
			stdio: ["ignore", "pipe", "pipe"],
		});

		const hardTimeout = setTimeout(() => {
			if (!done) {
				killReason = `wall-clock timeout (${Math.round(opts.timeoutMs / 1000)}s)`;
				child.kill("SIGTERM");
			}
		}, opts.timeoutMs);

		const stderrChunks: string[] = [];
		child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));
		// Captured, not discarded: for a `pi --print` child, stderr is exactly
		// where an auth failure, rate limit, or uncaught exception would land —
		// without it, every failure reason collapses to an uninformative "exited
		// with code 1".
		child.stderr.on("data", (chunk: Buffer) =>
			stderrChunks.push(chunk.toString()),
		);

		opts.signal?.addEventListener("abort", () => {
			if (!done) {
				killReason = "aborted by caller";
				child.kill("SIGTERM");
			}
		});

		child.on("close", (code, sig) => {
			done = true;
			clearTimeout(hardTimeout);
			const text = chunks.join("").trim();
			if (code === 0) {
				resolve({ ok: true, text });
				return;
			}
			const stderr = stderrChunks.join("").trim();
			const reason =
				killReason ??
				`${sig ? `killed by signal ${sig}` : `exited with code ${code}`}${stderr ? `: ${stderr.slice(-500)}` : ""}`;
			resolve({ ok: false, text, reason });
		});

		child.on("error", (err) => {
			done = true;
			clearTimeout(hardTimeout);
			resolve({
				ok: false,
				text: "",
				reason: `failed to spawn pi: ${err.message}`,
			});
		});
	});
}

export function extractFencedJson(text: string): unknown {
	const matches = [...text.matchAll(/```json\s*([\s\S]*?)```/g)];
	if (matches.length === 0) {
		throw new Error("no ```json block found in subprocess output");
	}
	// Last block wins — models sometimes show a draft before the final answer.
	const block = matches[matches.length - 1][1];
	try {
		return JSON.parse(block);
	} catch (err) {
		// ponytail: repair lone invalid \escapes in model string values (template
		// literals, regex snippets) then retry; structural breakage still throws the
		// original error. Upgrade path: tolerant parser if other break classes turn up.
		const repaired = block.replace(
			/\\(["\\/bfnrt]|u[0-9a-fA-F]{4})|\\/g,
			(m, valid) => (valid ? m : "\\\\"),
		);
		try {
			return JSON.parse(repaired);
		} catch {
			throw err; // surface the original failure, not the repair's
		}
	}
}
