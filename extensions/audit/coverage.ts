/**
 * What a lens or synthesis subprocess actually read, from its session file,
 * so the report can say what each one saw.
 */
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

export function realPath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

// Under pi's read tool limits (2000 lines, 50KB), so each page is one read.
const PAGE_BYTES = 45_000;
const PAGE_LINES = 1_800;

/** Splits text into pages at line breaks, each small enough for one read. */
export function splitPages(
	text: string,
	maxBytes = PAGE_BYTES,
	maxLines = PAGE_LINES,
): string[] {
	const pages: string[] = [];
	let lines: string[] = [];
	let bytes = 0;
	for (const line of text.split("\n")) {
		const size = Buffer.byteLength(line) + 1;
		if (lines.length && (bytes + size > maxBytes || lines.length >= maxLines)) {
			pages.push(lines.join("\n"));
			lines = [];
			bytes = 0;
		}
		// ponytail: a line over the read limit stays intact and loses coverage. Lossless continuation fragments would cover it.
		lines.push(line);
		bytes += size;
	}
	if (lines.length) pages.push(lines.join("\n"));
	return pages;
}

export function readCoverage(
	sessionJsonl: string,
	cwd: string,
	inputs: ReadonlyMap<string, string>,
): { opened: Set<string>; complete: Set<string> } {
	const calls = new Map<string, { path: string; start: number }>();
	const remaining = new Map(
		[...inputs].map(([path, text]) => {
			const lines = text.split("\n");
			return [path, { lines, seen: new Set<number>() }] as const;
		}),
	);
	const canonicalInputs = new Map(
		[...inputs.keys()].map((path) => [realPath(path), path]),
	);
	const opened = new Set<string>();
	for (const line of sessionJsonl.split("\n")) {
		if (
			!line.includes('"toolCall"') &&
			!(line.includes('"toolResult"') && line.includes('"audit_read"'))
		)
			continue;
		let event: {
			message?: {
				role?: string;
				content?: {
					type?: string;
					id?: string;
					name?: string;
					text?: string;
					arguments?: { path?: unknown; offset?: number | null };
				}[];
				toolName?: string;
				toolCallId?: string;
				isError?: boolean;
			};
		};
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		const message = event?.message;
		if (!Array.isArray(message?.content)) continue;
		if (message.role === "assistant") {
			for (const block of message.content) {
				const path = block?.arguments?.path;
				const offset = block?.arguments?.offset;
				if (
					block?.type === "toolCall" &&
					typeof block.id === "string" &&
					block.id &&
					block.name === "audit_read" &&
					typeof path === "string" &&
					(offset == null || Number.isSafeInteger(offset))
				)
					calls.set(block.id, {
						path: resolve(cwd, path),
						start: Math.max(0, (offset ?? 1) - 1),
					});
			}
		} else if (
			message?.role === "toolResult" &&
			message.toolName === "audit_read" &&
			message.toolCallId &&
			!message.isError
		) {
			const call = calls.get(message.toolCallId);
			const text = message.content.find(
				(block) => block?.type === "text",
			)?.text;
			if (!call || typeof text !== "string") continue;
			const canonical = realPath(call.path);
			opened.add(canonical);
			const input =
				remaining.get(call.path) ??
				remaining.get(canonicalInputs.get(canonical) ?? "");
			if (!input) continue;
			const lines = text.split("\n");
			for (
				let i = 0;
				i < lines.length && lines[i] === input.lines[call.start + i];
				i++
			)
				input.seen.add(call.start + i);
		}
	}
	const complete = new Set(
		[...remaining]
			.filter(([, input]) => input.seen.size === input.lines.length)
			.map(([path]) => path),
	);
	return { opened, complete };
}
