import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import { promisify } from "node:util";

const execGit = promisify(execFile);

export async function gitGrepMatches(
	cwd: string,
	args: string[],
	signal?: AbortSignal,
) {
	let stdout: string;
	try {
		({ stdout } = await execGit(
			"git",
			[
				"grep",
				"--full-name",
				"--null",
				"-n",
				"-I",
				"--no-column",
				"--no-break",
				"--no-heading",
				"--no-color",
				"--no-textconv",
				"--untracked",
				"--exclude-standard",
				"--no-recurse-submodules",
				...args,
			],
			{ cwd, signal, timeout: 10_000, maxBuffer: 1024 * 1024 },
		));
	} catch (error) {
		if ((error as { code?: unknown }).code !== 1)
			throw new Error(
				"Git search failed or exceeded its limit. Try a narrower path or pattern.",
			);
		stdout = "";
	}
	return stdout.matchAll(/([^\0]+)\0(\d+)\0([^\n]*)\n/g);
}

export function isWithinCheckout(root: string, path: string): boolean {
	const rel = relative(root, path);
	return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

export async function reviewPaths(cwd: string, inputs: string[]) {
	const root = await realpath(cwd);
	const allowedInputs = new Map(
		(
			await Promise.all(
				inputs.map(async (path) => {
					const target = join(await realpath(dirname(path)), basename(path));
					return [
						[path, target],
						[target, target],
					] as const;
				}),
			)
		).flat(),
	);
	const { stdout } = await execGit(
		"git",
		["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
		{
			cwd: root,
			maxBuffer: 16 * 1024 * 1024,
			timeout: 10_000,
			encoding: "buffer",
		},
	);
	if (!isUtf8(stdout))
		throw new Error("Cannot list review files with non-UTF-8 paths.");
	const files = new Set(
		stdout
			.toString()
			.split("\0")
			.filter(
				(path) =>
					path &&
					!path.endsWith("/") &&
					!path.split(sep).some((part) => part.toLowerCase() === ".git"),
			),
	);
	const dirs = new Set(["."]);
	for (const file of files) {
		for (let dir = dirname(file); !dirs.has(dir); dir = dirname(dir))
			dirs.add(dir);
	}
	const nested = new Map<string, Promise<boolean>>();
	const inNestedCheckout = async (dir: string): Promise<boolean> => {
		if (dir === ".") return false;
		let found = nested.get(dir);
		if (!found) {
			found = lstat(join(root, dir, ".git")).then(
				() => true,
				(error: NodeJS.ErrnoException) => {
					if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
					return inNestedCheckout(dirname(dir));
				},
			);
			nested.set(dir, found);
		}
		return found;
	};
	const check = async (path: string, tool: "read" | "grep") => {
		const requested = resolve(cwd, path);
		const input = tool === "read" ? allowedInputs.get(requested) : undefined;
		if (
			!input &&
			!isWithinCheckout(cwd, requested) &&
			!isWithinCheckout(root, requested)
		)
			throw new Error("Review tools cannot access paths outside the checkout.");
		const target = await realpath(requested);
		if (input ? target !== input : !isWithinCheckout(root, target))
			throw new Error("Review tools cannot access paths outside the checkout.");
		const entry = await lstat(target);
		if (!(entry.isFile() || (tool === "grep" && entry.isDirectory())))
			throw new Error(
				"Review tools can only access ordinary files and directories.",
			);
		if (input) return target;
		const listed = entry.isDirectory() ? dirs : files;
		const from =
			relative(isWithinCheckout(root, requested) ? root : cwd, requested) ||
			".";
		const to = relative(root, target) || ".";
		if (
			!listed.has(from) ||
			!listed.has(to) ||
			(await inNestedCheckout(entry.isDirectory() ? from : dirname(from))) ||
			(await inNestedCheckout(entry.isDirectory() ? to : dirname(to)))
		)
			throw new Error(
				"Review tools can only access files Git lists for this checkout.",
			);
		return target;
	};
	return { root, files, check };
}
