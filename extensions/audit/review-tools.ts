import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join, relative } from "node:path";
import {
	createGrepToolDefinition,
	createReadToolDefinition,
	type ExtensionAPI,
	type ToolDefinition,
	truncateHead,
	truncateLine,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import {
	gitGrepMatches,
	isWithinCheckout,
	reviewPaths,
} from "./review-paths.ts";

export default async function (pi: ExtensionAPI) {
	const files = JSON.parse(process.env.AUDIT_INPUT_FILES ?? "null");
	if (!Array.isArray(files) || files.some((path) => typeof path !== "string"))
		throw new Error("Missing Audit input file list.");
	const cwd = process.cwd();
	const { check, files: sourceFiles, root } = await reviewPaths(cwd, files);

	const openFile = async (path: string) => {
		const target = await check(path, "read");
		const file = await open(
			target,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		try {
			if (!(await file.stat()).isFile())
				throw new Error("Not an ordinary file.");
			return file;
		} catch (error) {
			await file.close();
			throw error;
		}
	};

	const register = <T extends TSchema, D>(
		name: "read" | "grep",
		tool: ToolDefinition<T, D>,
	) =>
		pi.registerTool({
			...tool,
			name: `audit_${name}`,
			async execute(id, params, signal, update, ctx) {
				const input = params as { path?: string };
				const path = await check(input.path ?? ".", name);
				// Pi normalizes Unicode spaces before opening a path; don't let it open a different entry.
				if (/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/.test(path))
					throw new Error(
						"Audit cannot open this path because Pi would normalize its spaces.",
					);
				return tool.execute(id, { ...params, path }, signal, update, ctx);
			},
		});

	register("read", {
		...createReadToolDefinition(cwd, {
			operations: {
				access: (path) => check(path, "read").then(() => {}),
				async readFile(path) {
					const file = await openFile(path);
					try {
						return await file.readFile();
					} finally {
						await file.close();
					}
				},
				async *createReadStream(path) {
					const file = await openFile(path);
					try {
						yield* file.createReadStream({ autoClose: false });
					} finally {
						await file.close();
					}
				},
			},
		}),
		description:
			"Read a file Git lists for this checkout, or a supplied Audit input. Use offset and limit for partial reads.",
	});
	register("grep", {
		...createGrepToolDefinition(cwd),
		description:
			"Search Git-listed files for an extended regex or literal string. Returns paths and line numbers. Nested checkouts are excluded.",
		async execute(
			_id,
			{ pattern, path, glob, literal, ignoreCase, context, limit },
			signal,
		) {
			const target = path ?? root;
			const directory = (await lstat(target)).isDirectory();
			const filter = glob?.replace(/^(?:\.\/)+/, "");
			const args = [literal ? "-F" : "-E"];
			if (ignoreCase) args.push("-i");
			if (context && context > 0)
				args.push("-C", String(Math.min(20, Math.floor(context))));
			args.push(
				"-e",
				pattern,
				"--",
				directory
					? filter
						? `:(glob)${filter.includes("/") ? filter : `**/${filter}`}`
						: "."
					: `:(literal)${relative(root, target)}`,
			);
			const matches = await gitGrepMatches(
				directory ? target : root,
				args,
				signal,
			);
			const results: string[] = [];
			const allowed = new Map<string, boolean>();
			const maxLines = Math.max(1, Math.min(1000, Math.floor(limit ?? 100)));
			for (const [, file, line, text] of matches) {
				if (!sourceFiles.has(file)) continue;
				const absolute = join(root, file);
				if (
					directory ? !isWithinCheckout(target, absolute) : absolute !== target
				)
					continue;
				if (!allowed.has(file))
					allowed.set(
						file,
						await check(absolute, "read").then(
							() => true,
							() => false,
						),
					);
				if (!allowed.get(file)) continue;
				results.push(
					`${relative(directory ? target : root, absolute)}:${line}: ${truncateLine(text).text}`,
				);
				if (results.length > maxLines) break;
			}
			const output = truncateHead(results.join("\n"), { maxLines });
			return {
				content: [
					{
						type: "text" as const,
						text: output.content
							? `${output.content}${output.truncated ? "\n\n[Search output truncated. Narrow the path or pattern.]" : ""}`
							: "No matches found",
					},
				],
				details: undefined,
			};
		},
	});
}
