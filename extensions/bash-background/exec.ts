import { spawn } from "node:child_process";
import { constants } from "node:os";

export interface Adoption {
	command: string;
	cwd: string;
	child: ReturnType<typeof spawn>;
	stdout: Buffer;
	stderr: Buffer;
	startTime: number;
}

export interface ExecDeps {
	shell: { shell: string; args: string[] };
	thresholdMs: number;
	/** Resolves with the managed process id, or null when the manager can't take the child. */
	adopt: (a: Adoption) => Promise<string | null>;
	/** The manager only logs a kill, so the caller has to wake the agent itself. */
	onBackgroundTimeout?: (id: string, seconds: number) => void;
}

export interface ExecOptions {
	onData: (data: Buffer) => void;
	signal?: AbortSignal;
	/** Seconds. Still enforced after a handoff. */
	timeout?: number;
	env?: NodeJS.ProcessEnv;
}

export interface ExecResult {
	exitCode: number | null;
	/** Set when the command was handed to the process manager instead of finishing. */
	handoffId?: string;
}

// A child that pi hasn't handed over yet dies with pi. Mirrors the built-in
// tool's pid tracking, which isn't exported. SIGKILL of pi itself still orphans it.
const tracked = new Set<number>();
let exitHookInstalled = false;
function track(pid: number) {
	tracked.add(pid);
	if (exitHookInstalled) return;
	exitHookInstalled = true;
	process.on("exit", () => {
		for (const p of tracked)
			try {
				process.kill(-p, "SIGKILL");
			} catch {}
	});
}

export function execWithHandoff(
	deps: ExecDeps,
	command: string,
	cwd: string,
	{ onData, signal, timeout, env }: ExecOptions,
): Promise<ExecResult> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(new Error("aborted"));
		const startTime = Date.now();
		const child = spawn(deps.shell.shell, [...deps.shell.args, command], {
			cwd,
			env,
			detached: true,
			stdio: ["pipe", "pipe", "pipe"],
		});
		if (child.pid) track(child.pid);
		child.stdin?.on("error", () => {});
		child.stdin?.end();

		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		const onOut = (d: Buffer) => {
			stdout.push(d);
			onData(d);
		};
		const onErr = (d: Buffer) => {
			stderr.push(d);
			onData(d);
		};
		child.stdout?.on("data", onOut);
		child.stderr?.on("data", onErr);

		let phase: "foreground" | "adopting" | "background" | "settled" =
			"foreground";
		let exitCode: number | undefined;
		let backgroundId = "";
		const timers: NodeJS.Timeout[] = [];
		const killTree = () => {
			try {
				if (child.pid) process.kill(-child.pid, "SIGKILL");
			} catch {}
		};
		const settle = (fn: () => void) => {
			if (phase === "settled" || phase === "background") return;
			phase = "settled";
			if (child.pid) tracked.delete(child.pid);
			for (const t of timers) clearTimeout(t);
			signal?.removeEventListener("abort", onAbort);
			fn();
		};
		const onAbort = () => {
			killTree();
			settle(() => reject(new Error("aborted")));
		};
		signal?.addEventListener("abort", onAbort, { once: true });

		const timeoutTimer =
			timeout === undefined
				? undefined
				: setTimeout(() => {
						killTree();
						if (phase === "background")
							deps.onBackgroundTimeout?.(backgroundId, timeout);
						else settle(() => reject(new Error(`timeout:${timeout}`)));
					}, timeout * 1000);
		timeoutTimer?.unref();
		if (timeoutTimer) timers.push(timeoutTimer);

		child.once("error", (err) => settle(() => reject(err)));
		child.once("close", (code, sig) => {
			exitCode = code ?? (sig ? 128 + (constants.signals[sig] ?? 0) : 1);
			if (phase === "foreground") settle(() => resolve({ exitCode }));
			if (phase === "background") clearTimeout(timeoutTimer);
		});

		if (!Number.isFinite(deps.thresholdMs)) return;
		const handoff = setTimeout(async () => {
			if (phase !== "foreground") return;
			phase = "adopting";
			const id = await deps
				.adopt({
					command,
					cwd,
					child,
					stdout: Buffer.concat(stdout),
					stderr: Buffer.concat(stderr),
					startTime,
				})
				.catch(() => null);
			if (id) {
				child.stdout?.off("data", onOut);
				child.stderr?.off("data", onErr);
				signal?.removeEventListener("abort", onAbort);
				if (child.pid) tracked.delete(child.pid);
				phase = "background";
				backgroundId = id;
				resolve({ exitCode: 0, handoffId: id });
				return;
			}
			phase = "foreground";
			if (exitCode !== undefined) settle(() => resolve({ exitCode }));
		}, deps.thresholdMs);
		timers.push(handoff);
	});
}
