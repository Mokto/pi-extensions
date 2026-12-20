// Shared op runner, started by client.mjs under `script` so every op it spawns
// shares one controlling tty, which is what 1Password ties a Touch ID approval to.
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import net from "node:net";
import { dirname } from "node:path";
import { opEnv } from "./env.mjs";

const [sock, realOp] = process.argv.slice(2);
// Longer than 1Password's 10-min idle window, so exiting never drops a live approval.
const IDLE_MS = 15 * 60_000;

const dir = dirname(sock);
mkdirSync(dir, { recursive: true, mode: 0o700 });
if (statSync(dir).uid !== process.getuid()) process.exit(1);
chmodSync(dir, 0o700);

let idle;
const bump = () => {
	clearTimeout(idle);
	idle = setTimeout(() => process.exit(0), IDLE_MS);
};
bump();

const reply = (conn, code, stdout, stderr) =>
	conn.end(
		JSON.stringify({
			code,
			stdout: stdout.toString("base64"),
			stderr: stderr.toString("base64"),
		}),
	);

const server = net.createServer({ allowHalfOpen: true }, (conn) => {
	bump();
	const chunks = [];
	conn.on("data", (d) => chunks.push(d));
	conn.on("error", () => {});
	conn.on("end", () => {
		let req;
		try {
			req = JSON.parse(Buffer.concat(chunks).toString());
		} catch {
			return reply(
				conn,
				2,
				Buffer.alloc(0),
				Buffer.from("op-cache: bad request\n"),
			);
		}
		if (!Array.isArray(req.args) || ["run", "signin"].includes(req.args[0])) {
			return reply(
				conn,
				2,
				Buffer.alloc(0),
				Buffer.from("op-cache: broker doesn't run op run or signin\n"),
			);
		}
		const out = [];
		const err = [];
		// stdin: base64 data the caller piped in, else the broker's pty.
		const piped = typeof req.stdin === "string";
		const child = spawn(realOp, req.args, {
			cwd: typeof req.cwd === "string" ? req.cwd : "/",
			stdio: [piped ? "pipe" : "inherit", "pipe", "pipe"],
			env: { ...process.env, ...opEnv(req.env ?? {}) },
		});
		if (piped) {
			child.stdin.on("error", () => {});
			child.stdin.end(Buffer.from(req.stdin, "base64"));
		}
		child.stdout.on("data", (d) => out.push(d));
		child.stderr.on("data", (d) => err.push(d));
		child.on("error", (e) =>
			reply(
				conn,
				127,
				Buffer.alloc(0),
				Buffer.from(`op-cache: ${e.message}\n`),
			),
		);
		child.on("close", (code) => {
			bump();
			reply(conn, code ?? 1, Buffer.concat(out), Buffer.concat(err));
		});
	});
});

server.on("error", (e) => {
	if (e.code !== "EADDRINUSE") process.exit(1);
	// Another broker may be live; if not, the socket file is stale.
	net
		.connect(sock)
		.on("connect", () => process.exit(0))
		.on("error", () => {
			unlinkSync(sock);
			server.listen(sock);
		});
});
server.on("listening", () => chmodSync(sock, 0o600));
server.listen(sock);
