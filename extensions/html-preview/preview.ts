import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createServer } from "node:http";
import { extname } from "node:path";

const HOST = "127.0.0.1";
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_PREVIEWS = 20;
const CSP =
	"sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

async function snapshot(path: string): Promise<Buffer> {
	if (![".html", ".htm"].includes(extname(path).toLowerCase())) {
		throw new Error("Use an .html or .htm file.");
	}
	const file = await open(
		path,
		constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
	);
	try {
		const stat = await file.stat();
		if (!stat.isFile()) throw new Error("Use a regular HTML file.");
		if (stat.size > MAX_BYTES)
			throw new Error("HTML previews are limited to 5 MiB.");
		const chunks: Buffer[] = [];
		for await (const chunk of file.createReadStream({
			end: MAX_BYTES,
			autoClose: false,
		})) {
			chunks.push(chunk);
		}
		const body = Buffer.concat(chunks);
		if (body.length > MAX_BYTES)
			throw new Error("HTML previews are limited to 5 MiB.");
		return body;
	} finally {
		await file.close();
	}
}

export function createHtmlPreview() {
	const pages = new Map<string, Buffer>();
	const lifetime = new AbortController();
	let authority = "";
	let listening: Promise<unknown> | undefined;

	const server = createServer((req, res) => {
		const body = req.headers.host === authority && pages.get(req.url ?? "");
		if (!body || (req.method !== "GET" && req.method !== "HEAD")) {
			res.writeHead(404).end();
			return;
		}
		res.writeHead(200, {
			"Content-Type": "text/html; charset=utf-8",
			"Content-Length": body.length,
			"Content-Security-Policy": CSP,
			"Cross-Origin-Resource-Policy": "same-origin",
			"X-Content-Type-Options": "nosniff",
			"Cache-Control": "no-store",
			"Referrer-Policy": "no-referrer",
		});
		res.end(req.method === "HEAD" ? undefined : body);
	});

	return {
		async publish(path: string, signal?: AbortSignal): Promise<string> {
			lifetime.signal.throwIfAborted();
			signal?.throwIfAborted();
			const body = await snapshot(path);
			lifetime.signal.throwIfAborted();
			signal?.throwIfAborted();
			if (!listening) {
				listening = once(server, "listening", { signal: lifetime.signal });
				server.listen(0, HOST).unref();
			}
			await listening;
			lifetime.signal.throwIfAborted();
			signal?.throwIfAborted();
			if (pages.size >= MAX_PREVIEWS)
				throw new Error(
					`This session has too many HTML previews (limit ${MAX_PREVIEWS}). Links already given still work: reuse one, or tell the user the file path. Calling again won't help.`,
				);
			const address = server.address();
			if (!address || typeof address === "string")
				throw new Error("The preview server didn't start.");
			authority = `${HOST}:${address.port}`;
			const route = `/${randomBytes(24).toString("hex")}/preview.html`;
			pages.set(route, body);
			return `http://${authority}${route}`;
		},
		close() {
			lifetime.abort();
			pages.clear();
			server.close();
			server.closeAllConnections();
		},
	};
}
