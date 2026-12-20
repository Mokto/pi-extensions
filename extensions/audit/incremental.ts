/**
 * Re-running /audit on a branch reviews only the files whose diff changed since
 * the last complete run, unless a file dropped out of the diff. The baseline
 * is one hash per file; findings on unchanged files stay in the earlier report.
 */
import { readFile } from "node:fs/promises";
import { chunkPath, splitChunks } from "./git-diff.ts";
import { saveJson } from "./memory.ts";

/** A path that dropped out has no hunk to re-review, so return undefined to review the whole diff. */
export function changedPaths(
	digests: Map<string, string>,
	reviewed: Record<string, string>,
): Set<string> | undefined {
	if (Object.keys(reviewed).some((path) => !digests.has(path))) return;
	return new Set(
		[...digests].filter(([p, hash]) => reviewed[p] !== hash).map(([p]) => p),
	);
}

const SIZE_LABEL =
	/ \((?:only partly|not) in this diff: over the size limit\)$/;

/**
 * The packed diff with only the `changed` files' chunks. Every file stays in
 * the changed-file list the lenses read; the unchanged ones are marked.
 */
export function onlyChanged(
	diff: string,
	digests: Map<string, string>,
	changed: Set<string>,
): string {
	const [header, ...chunks] = splitChunks(diff);
	const kept = chunks.filter((c) => changed.has(chunkPath(c) ?? ""));
	const marked = header
		.split("\n")
		.map((line) => {
			// Drop the size-limit label too: if the file's hunk was dropped as unchanged, "only partly in this diff" would be false.
			const path = line.replace(SIZE_LABEL, "").slice(2);
			return line.startsWith("- ") && digests.has(path) && !changed.has(path)
				? `- ${path} (not in this diff: unchanged since the last audit)`
				: line;
		})
		.join("\n");
	return `${marked.trimEnd()}\n\n${kept.map((c) => c.replace(/\n+$/, "")).join("\n\n")}`;
}

/** A missing, unreadable or wrong-shaped file is no baseline. */
export async function loadReviewed(
	path: string,
): Promise<Record<string, string> | undefined> {
	try {
		const saved = JSON.parse(await readFile(path, "utf8"));
		return typeof saved === "object" &&
			saved !== null &&
			!Array.isArray(saved) &&
			Object.values(saved).every((v) => typeof v === "string")
			? saved
			: undefined;
	} catch {
		return undefined;
	}
}

export const saveReviewed = (path: string, digests: Map<string, string>) =>
	saveJson(path, Object.fromEntries(digests));
