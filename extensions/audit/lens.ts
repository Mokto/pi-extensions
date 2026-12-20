/**
 * Lens dispatch — checklist + shared rules + diff file pointer, then a
 * `pi --print` subprocess. The diff is passed as a file path, not inlined
 * (see subprocess.ts MAX_PROMPT_CHARS).
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { LENS_TIMEOUT_MS, LENSES_DIR, SESSIONS_DIR } from "./constants.ts";
import { type Finding, LENS_PREFIX, type Lens } from "./schema.ts";
import {
	extractFencedJson,
	runPiSubprocess,
	type ThinkingLevel,
} from "./subprocess.ts";

async function buildLensSystemPrompt(lens: Lens): Promise<string> {
	const [shared, checklist] = await Promise.all([
		readFile(join(LENSES_DIR, "_shared.md"), "utf8"),
		readFile(join(LENSES_DIR, `${lens}.md`), "utf8"),
	]);
	return `${checklist.trim()}\n\n---\n\n${shared.trim()}`;
}

function diffPagesSection(pages: string[]): string {
	return [
		"## Diff",
		pages.length === 1
			? "Not inlined here. Read it first with your read-only tools:"
			: `Not inlined here. It is split into ${pages.length} pages that each fit one read. Read every page before you write any finding; issue the reads together in one turn:`,
		...pages.map((p) => `- \`${p}\``),
	].join("\n");
}

function buildLensPrompt(pages: string[], context?: string): string {
	return [
		diffPagesSection(pages),
		context ? `\n## Additional context\n${context}` : "",
		"\nReturn only the JSON block as specified in your instructions.",
	]
		.filter(Boolean)
		.join("\n");
}

export async function runLens(opts: {
	lens: Lens;
	diffPages: string[];
	context?: string;
	model: string;
	thinking?: ThinkingLevel;
	cwd: string;
	parentSessionId: string;
	signal?: AbortSignal;
	pi?: ExtensionAPI;
	sessionPath?: string;
}): Promise<Finding[]> {
	const systemPrompt = await buildLensSystemPrompt(opts.lens);
	const prompt = buildLensPrompt(opts.diffPages, opts.context);
	const sessionPath =
		opts.sessionPath ??
		join(
			SESSIONS_DIR,
			`audit-${opts.lens}-${opts.parentSessionId}-${randomUUID().slice(0, 8)}.jsonl`,
		);

	const result = await runPiSubprocess({
		prompt,
		systemPrompt,
		model: opts.model,
		thinking: opts.thinking,
		inputFiles: opts.diffPages,
		timeoutMs: LENS_TIMEOUT_MS,
		sessionPath,
		cwd: opts.cwd,
		signal: opts.signal,
		pi: opts.pi,
		parentSessionId: opts.parentSessionId,
		task: `${opts.lens} lens`,
	});

	if (!result.ok) {
		throw new Error(`${opts.lens} lens failed: ${result.reason}`);
	}

	let findings: Finding[];
	try {
		const parsed = extractFencedJson(result.text);
		if (!Array.isArray(parsed)) throw new Error("expected a JSON array");
		for (const el of parsed) {
			const rec = el as Record<string, unknown> | null;
			if (typeof rec !== "object" || rec === null) {
				throw new Error("expected every array element to be a finding object");
			}
			if (rec.id !== undefined && typeof rec.id !== "string") {
				throw new Error(
					'expected every finding\'s "id" to be a string or absent',
				);
			}
		}
		findings = parsed as Finding[];
	} catch (err) {
		throw new Error(
			`${opts.lens} lens returned unparseable output (${(err as Error).message}). ` +
				`Raw tail: ${result.text.slice(-300)}`,
		);
	}

	const prefix = LENS_PREFIX[opts.lens];
	const usedIds = new Set<string>();
	findings = findings.map((f, i) => {
		let id = f.id?.startsWith(`${prefix}-`) ? f.id : `${prefix}-${i + 1}`;
		let n = i + 1;
		while (usedIds.has(id)) id = `${prefix}-${++n}`;
		usedIds.add(id);
		return {
			...f,
			lens: opts.lens,
			id,
			title: typeof f.title === "string" ? f.title : undefined,
			plain: f.plain ?? (f as { summary?: string }).summary ?? f.detail,
		};
	});

	return findings;
}
