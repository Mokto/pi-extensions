import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Without a tty, 1Password CLI can't tie a biometric approval to a terminal
 * session, so every `op` call from pi's bash tool prompts for Touch ID. This
 * puts `bin/op` first on PATH; it caches read-only calls for the session and
 * runs every call but run and signin through one shared broker (broker.mjs) that holds a pty.
 */
export default function (pi: ExtensionAPI) {
	const binDir = fileURLToPath(new URL("./bin", import.meta.url));
	let cacheDir: string | undefined;

	pi.on("session_start", () => {
		if (!process.env.PATH?.startsWith(`${binDir}:`)) {
			process.env.PATH = `${binDir}:${process.env.PATH}`;
		}
		process.env.PI_OP_NODE = process.execPath;
		process.env.PI_OP_BROKER_SOCK = join(
			tmpdir(),
			`pi-op-broker-${process.getuid?.()}`,
			"sock",
		);
		if (cacheDir) return;
		cacheDir = mkdtempSync(join(tmpdir(), "pi-op-cache-"));
		process.env.PI_OP_CACHE_DIR = cacheDir;
		process.env.PI_OP_CACHE_KEY = randomBytes(32).toString("hex");
	});

	pi.on("session_shutdown", () => {
		if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
		cacheDir = undefined;
		delete process.env.PI_OP_CACHE_DIR;
		delete process.env.PI_OP_CACHE_KEY;
	});
}
