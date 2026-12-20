// Runs one op call through the shared broker, starting it if needed.
// Usage: node client.mjs <real-op-path> <op args...>
import { spawn, spawnSync } from "node:child_process";
import { fstatSync, readFileSync, statSync } from "node:fs";
import net from "node:net";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { opEnv } from "./env.mjs";

const [realOp, ...args] = process.argv.slice(2);
const sock = process.env.PI_OP_BROKER_SOCK;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const connect = () =>
	new Promise((resolve) => {
		const s = net.connect(sock);
		s.once("connect", () => resolve(s));
		s.once("error", () => resolve(undefined));
	});

function ownedByMe() {
	try {
		return statSync(dirname(sock)).uid === process.getuid();
	} catch {
		return true;
	}
}

async function brokerSocket() {
	// ponytail: macOS only — Linux `script` takes `-c "cmd"`, so Linux goes direct.
	if (!sock || process.platform !== "darwin" || !ownedByMe()) return;
	const s = await connect();
	if (s) return s;
	const broker = fileURLToPath(new URL("./broker.mjs", import.meta.url));
	const { PI_OP_CACHE_KEY: _, ...env } = process.env;
	spawn("script", ["-q", "/dev/null", process.execPath, broker, sock, realOp], {
		cwd: "/",
		env,
		detached: true,
		stdio: "ignore",
	}).unref();
	for (let i = 0; i < 50; i++) {
		await sleep(100);
		const s = await connect();
		if (s) return s;
	}
}

const s = await brokerSocket();
if (!s) {
	const r = spawnSync(realOp, args, { stdio: "inherit" });
	process.exit(r.status ?? 1);
}

const chunks = [];
s.on("data", (d) => chunks.push(d));
s.on("end", () => {
	const res = JSON.parse(Buffer.concat(chunks).toString());
	process.stderr.write(Buffer.from(res.stderr, "base64"));
	process.stdout.write(Buffer.from(res.stdout, "base64"), () =>
		process.exit(res.code),
	);
});
// Only real piped data is forwarded: with none, op keeps the broker's pty as stdin,
// which is what Touch ID approvals were verified against.
let stdin;
if (!process.stdin.isTTY && !fstatSync(0).isCharacterDevice()) {
	const data = readFileSync(0);
	if (data.length) stdin = data.toString("base64");
}
s.end(
	JSON.stringify({ args, env: opEnv(process.env), cwd: process.cwd(), stdin }),
);
