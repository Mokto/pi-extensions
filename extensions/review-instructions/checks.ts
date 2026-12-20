import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import {
	basename,
	dirname,
	extname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const AGENTS = /^(AGENTS(?:\.override)?|CLAUDE(?:\.local)?|GEMINI)\.md$/i;
const SKIP = new Set([
	".git",
	"node_modules",
	".venv",
	"venv",
	"__pycache__",
	".next",
	".svelte-kit",
	"dist",
	"build",
	"coverage",
]);

export type Candidate = {
	file: string;
	line: number;
	check: string;
	detail: string;
};
export type Document = {
	file: string;
	kind: string;
	snapshot: string;
	lines: number;
	estimatedTokens: number;
	sha256: string;
	source?: string;
	lineOffset?: number;
};
export type Inventory = {
	root: string;
	repository: string | null;
	workspace: string;
	createdAt: string;
	discovery: string;
	documents: Document[];
	candidates: Candidate[];
	skipped: { file: string; reason: string }[];
	configuration: string[];
	otherMarkdown: string[];
	notChecked: string[];
};

async function git(cwd: string, ...args: string[]) {
	return (
		await exec("git", ["--no-optional-locks", "-C", cwd, ...args], {
			maxBuffer: 32 * 1024 * 1024,
		})
	).stdout;
}

function inside(root: string, path: string) {
	const rel = relative(root, path);
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function regularFile(root: string, path: string) {
	if (!inside(root, path)) return false;
	let current = root;
	for (const part of relative(root, path).split(sep)) {
		current = join(current, part);
		if ((await lstat(current)).isSymbolicLink()) return false;
	}
	return (await lstat(path)).isFile();
}

export async function reviewRoot(cwd: string, argument = "") {
	let path = argument.trim();
	if (
		(path.startsWith('"') && path.endsWith('"')) ||
		(path.startsWith("'") && path.endsWith("'"))
	)
		path = path.slice(1, -1);
	if (path === "~" || path.startsWith("~/"))
		path = join(homedir(), path.slice(1));
	const target = await realpath(resolve(cwd, path || "."));
	if (!(await lstat(target)).isDirectory())
		throw new Error("Choose a directory to review.");
	if (path) return target;
	try {
		return await realpath(
			(await git(target, "rev-parse", "--show-toplevel")).trim(),
		);
	} catch (error) {
		if (
			(error as { code?: number | string }).code === 128 ||
			(error as { code?: string }).code === "ENOENT"
		)
			return target;
		throw error;
	}
}

async function paths(root: string, inventory: Inventory, sessions: string) {
	try {
		inventory.repository = (
			await git(root, "rev-parse", "--show-toplevel")
		).trim();
	} catch (error) {
		const code = (error as { code?: number | string }).code;
		if (code !== 128 && code !== "ENOENT") throw error;
	}
	if (inventory.repository) {
		const deleted = new Set(
			(await git(root, "ls-files", "--deleted", "-z", "--", "."))
				.split("\0")
				.filter(Boolean),
		);
		for (const file of deleted)
			inventory.skipped.push({ file, reason: "Deleted tracked file" });
		inventory.discovery =
			"Git tracked and untracked, non-ignored files on disk; deleted files and symbolic links are skipped.";
		return [
			...new Set(
				(
					await git(
						root,
						"ls-files",
						"--cached",
						"--others",
						"--exclude-standard",
						"-z",
						"--",
						".",
					)
				)
					.split("\0")
					.filter((file) => file && !deleted.has(file)),
			),
		].sort();
	}
	inventory.discovery =
		"Filesystem traversal without Git ignore rules; generated/dependency folders and symbolic links are skipped.";
	const files: string[] = [];
	async function walk(dir: string) {
		for (const entry of await readdir(join(root, dir), {
			withFileTypes: true,
		})) {
			const file = join(dir, entry.name);
			if (
				entry.isSymbolicLink() ||
				inside(sessions, join(root, file)) ||
				(entry.isDirectory() && SKIP.has(entry.name))
			) {
				inventory.skipped.push({
					file,
					reason: entry.isSymbolicLink()
						? "Symbolic link"
						: "Generated/dependency folder or private session history",
				});
			} else if (entry.isDirectory()) await walk(file);
			else if (entry.isFile()) files.push(file);
		}
	}
	await walk("");
	return files.sort();
}

function prose(text: string) {
	let fence = "";
	return text.split("\n").map((line) => {
		const marker = line.match(/^\s{0,3}(`{3,}|~{3,})/);
		if (marker) {
			if (!fence) fence = marker[1];
			else if (marker[1][0] === fence[0] && marker[1].length >= fence.length)
				fence = "";
			return "";
		}
		return fence ? "" : line;
	});
}

// ponytail: Markdown/YAML syntax checks are heuristic candidates; use parsers if unsupported forms become noisy.
function markdownLinks(line: string) {
	const links: string[] = [];
	const starts = /\]\(/g;
	for (const match of line.matchAll(starts)) {
		const start = (match.index ?? 0) + 2;
		if (line[start] === "<") {
			const end = line.indexOf(">", start + 1);
			if (end !== -1) links.push(line.slice(start + 1, end));
			continue;
		}
		let depth = 0;
		let end = start;
		for (; end < line.length; end++) {
			if (line[end] === "\\") {
				end++;
				continue;
			}
			if (line[end] === "(") depth++;
			if (line[end] === ")" && depth-- === 0) break;
			if (/\s/.test(line[end]) && depth === 0) break;
		}
		if (end > start)
			links.push(line.slice(start, end).replace(/\\([()])/g, "$1"));
	}
	const definition = line.match(/^\s{0,3}\[[^\]]+\]:\s*(?:<([^>]+)>|(\S+))/);
	if (definition) links.push(definition[1] ?? definition[2]);
	return links;
}

function backtickedPaths(line: string) {
	return [...line.matchAll(/`([^`\n]+)`/g)]
		.map((match) => match[1])
		.filter(
			(value) =>
				/\.(?:md|py|[cm]?[jt]s|svelte|json|toml|ya?ml|sh|css)(?:#.*)?$/.test(
					value,
				) && !/\s/.test(value),
		);
}

function localReference(raw: string) {
	if (/^(?:[a-z][a-z\d+.-]*:|\/\/|~\/|\/)|[<>*{}$]/i.test(raw)) return null;
	try {
		const [file, ...fragment] = raw.split("#");
		return {
			file: decodeURIComponent(file),
			fragment: decodeURIComponent(fragment.join("#")),
		};
	} catch {
		return null;
	}
}

function anchors(text: string) {
	const result = new Set<string>();
	for (const line of prose(text)) {
		const heading = line.match(/^ {0,3}#{1,6}\s+(.+?)(?:\s+#+)?\s*$/);
		if (!heading) continue;
		const slug = heading[1]
			.toLowerCase()
			.replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "")
			.replace(/ /g, "-");
		let anchor = slug;
		for (let suffix = 1; result.has(anchor); suffix++)
			anchor = `${slug}-${suffix}`;
		result.add(anchor);
	}
	return result;
}

function field(frontmatter: string, name: string) {
	const match = frontmatter.match(new RegExp(`^${name}:[ \\t]*([^\\n]*)`, "m"));
	if (!match) return "";
	if (/^[>|][+-]?\s*$/.test(match[1]))
		return (
			frontmatter
				.slice((match.index ?? 0) + match[0].length)
				.match(/^(?:\n[ \t]+[^\n]*)+/)?.[0]
				.trim() ?? ""
		);
	const quoted = match[1].trim().match(/^(['"])(.*?)\1(?:\s+#.*)?$/);
	return quoted ? quoted[2] : match[1].replace(/\s+#.*$/, "").trim();
}

export async function runChecks(
	root: string,
	agentDir?: string,
): Promise<Inventory> {
	root = await realpath(root);
	const base = agentDir ?? join(homedir(), ".pi/agent");
	const canonicalAgentDir = await realpath(base).catch(() => resolve(base));
	const sessions = join(canonicalAgentDir, "sessions");
	const workspace = await mkdtemp(join(tmpdir(), "review-instructions-"));
	await mkdir(join(workspace, "files"));
	const report: Inventory = {
		root,
		repository: null,
		workspace,
		createdAt: new Date().toISOString(),
		discovery: "",
		documents: [],
		candidates: [],
		skipped: [],
		configuration: [],
		otherMarkdown: [],
		notChecked: [
			"Candidates need verification; regex checks do not establish conflicts, correctness, or whether a rule is necessary.",
			"No personal notes, session history, arbitrary home-directory references, or external link targets are followed automatically.",
			"Symbolic links, ignored files, and ancestor instructions outside the selected directory are not read.",
			"Code names, commands, linter overlap, historical drift, conditional loading, and tool-description claims need agent verification from source.",
			"Markdown checking covers inline links, link definitions, backticked paths, and ATX headings; other syntax and explicit HTML anchors need manual review.",
			"Skill metadata extraction handles plain/quoted scalars and folded/literal descriptions, not full YAML validation.",
			"Token counts are rough character/4 estimates, not model tokenization or measured per-task loads.",
		],
	};
	const excluded = new Set<string>();
	const all = (await paths(root, report, sessions)).filter((file) => {
		if (resolve(root, file) === join(canonicalAgentDir, "AGENTS.md")) {
			report.skipped.push({
				file,
				reason:
					"Installed instructions included only through the managed shared block",
			});
			return false;
		}
		const parts = file.split(sep);
		const index = parts.findIndex((part) => SKIP.has(part));
		if (index !== -1) {
			excluded.add(parts.slice(0, index + 1).join(sep));
			return false;
		}
		if (inside(sessions, resolve(root, file))) {
			excluded.add(relative(root, sessions));
			return false;
		}
		return true;
	});
	for (const file of excluded)
		report.skipped.push({
			file,
			reason: "Generated/dependency folder or private session history",
		});
	const files = new Set(all);
	const basenames = new Map<string, string[]>();
	for (const file of all) {
		const name = basename(file);
		const entries = basenames.get(name) ?? [];
		entries.push(file);
		basenames.set(name, entries);
	}
	const skillDirs = all
		.filter((file) => basename(file) === "SKILL.md")
		.map(dirname);
	const source =
		/(?:^|\/)(?:\.pi\/extensions|pi\/agent\/extensions|\.claude\/hooks)\//;
	const kind = (file: string) => {
		const location = relative(report.repository ?? root, resolve(root, file))
			.split(sep)
			.join("/");
		if (/^\.claude\/settings\.json$/.test(location))
			return "hook-configuration";
		if (
			AGENTS.test(basename(file)) ||
			/(?:^|\/)(?:CODESTYLE|CONVENTIONS|copilot-instructions)\.md$/i.test(
				file,
			) ||
			basename(file) === ".cursorrules"
		)
			return "instructions";
		if (basename(file) === "SKILL.md") return "skill";
		if (
			/\.md$/i.test(file) &&
			skillDirs.some((dir) => inside(resolve(root, dir), resolve(root, file)))
		)
			return "skill-reference";
		if (
			/\.(md|mdc)$/i.test(file) &&
			/(?:^|\/)(?:\.claude\/rules|\.cursor\/rules|\.github\/instructions|\.pi\/prompts)\//.test(
				location,
			)
		)
			return "instructions";
		if (
			source.test(location) &&
			!/\.(?:test|spec)\.[cm]?[jt]s$/.test(file) &&
			/\.(?:md|[cm]?[jt]s)$/.test(file)
		)
			return /\.md$/.test(file) ? "extension-text" : "extension-source";
		return null;
	};
	const texts = new Map<string, string>();
	const kinds = new Map<string, string>();
	const add = async (file: string, type: string) => {
		if (texts.has(file)) return;
		try {
			if (!(await regularFile(root, resolve(root, file)))) {
				report.skipped.push({
					file,
					reason: "Symbolic link or non-regular file",
				});
				return;
			}
			texts.set(file, await readFile(join(root, file), "utf8"));
			kinds.set(file, type);
		} catch (error) {
			report.skipped.push({ file, reason: String(error) });
		}
	};
	for (const file of all) {
		const type = kind(file);
		if (type) await add(file, type);
		else if (
			/(?:^|\/)(?:\.pi|\.agents|\.claude|\.cursor)\//.test(
				relative(report.repository ?? root, resolve(root, file)),
			)
		) {
			try {
				if ((await lstat(join(root, file))).isSymbolicLink())
					report.skipped.push({
						file,
						reason:
							"Linked resource directory; symbolic links are not followed",
					});
			} catch (error) {
				report.skipped.push({ file, reason: String(error) });
			}
		}
		if (
			/(?:^|\/)(?:biome\.jsonc?|pyproject\.toml|ruff\.toml|\.markdownlint[^/]*|eslint\.config\.[^/]+|\.eslintrc[^/]*|package\.json)$/.test(
				file,
			)
		)
			report.configuration.push(file);
	}
	let baseline: { source: string; lineOffset: number } | undefined;
	if (agentDir) {
		const file = join(agentDir, "AGENTS.md");
		try {
			const content = await readFile(file, "utf8");
			const shared = content.match(
				/^[^\S\n]*<!-- BEGIN SHARED AGENTS[^\n]*-->\n([\s\S]*?)^<!-- END SHARED AGENTS -->/m,
			);
			if (shared) {
				texts.set("<shared>/AGENTS.md", shared[1]);
				kinds.set("<shared>/AGENTS.md", "shared-baseline");
				const start = (shared.index ?? 0) + shared[0].indexOf("\n") + 1;
				baseline = {
					source: file,
					lineOffset: content.slice(0, start).split("\n").length - 1,
				};
			} else
				report.skipped.push({
					file,
					reason: "No managed shared block; personal instructions excluded",
				});
		} catch (error) {
			report.skipped.push({
				file,
				reason: `Shared baseline unavailable: ${String(error)}`,
			});
		}
	} else
		report.skipped.push({
			file: "<shared>/AGENTS.md",
			reason: "Shared baseline not supplied",
		});

	const resolveRef = async (src: string, raw: string, markdown = false) => {
		const ref = localReference(raw);
		if (!ref) return null;
		const target = ref.file
			? resolve(root, dirname(src), ref.file)
			: resolve(root, src);
		if (!inside(root, target)) return { ...ref, path: null, ambiguous: false };
		const rel = relative(root, target);
		let current = root;
		for (const part of rel.split(sep)) {
			current = join(current, part);
			try {
				if ((await lstat(current)).isSymbolicLink()) {
					report.skipped.push({
						file: rel,
						reason: "Reference includes symbolic link",
					});
					return null;
				}
			} catch (error) {
				if (
					["ENOENT", "ENOTDIR"].includes(
						(error as NodeJS.ErrnoException).code ?? "",
					)
				)
					break;
				throw error;
			}
		}
		if (files.has(rel)) return { ...ref, path: rel, ambiguous: false };
		if (markdown) return { ...ref, path: rel, ambiguous: false };
		if (files.has(ref.file))
			return { ...ref, path: ref.file, ambiguous: false };
		const matches = (basenames.get(basename(ref.file)) ?? []).filter(
			(file) => file === ref.file || file.endsWith(`/${ref.file}`),
		);
		return {
			...ref,
			path: matches.length > 1 ? null : (matches[0] ?? rel),
			ambiguous: matches.length > 1,
		};
	};
	for (const [file, text] of texts) {
		if (
			kinds.get(file) === "shared-baseline" ||
			kinds.get(file) === "extension-source" ||
			kinds.get(file) === "hook-configuration"
		)
			continue;
		for (const line of prose(text))
			for (const link of new Set([
				...markdownLinks(line),
				...backtickedPaths(line),
			])) {
				const ref = await resolveRef(
					file,
					link,
					markdownLinks(line).includes(link),
				);
				if (!ref) continue;
				if (ref.path === null)
					report.skipped.push({
						file: `${file} → ${link}`,
						reason: ref.ambiguous
							? "Short reference matches multiple files; no target selected"
							: "Reference leaves the selected directory",
					});
				else if (/\.md$/i.test(ref.path) && files.has(ref.path))
					await add(ref.path, "linked-reference");
			}
	}

	for (const file of all) {
		if (!/\.(md|mdx|mdc)$/i.test(file) || texts.has(file)) continue;
		try {
			if (await regularFile(root, resolve(root, file)))
				report.otherMarkdown.push(file);
			else
				report.skipped.push({
					file,
					reason: "Symbolic link or non-regular file",
				});
		} catch (error) {
			report.skipped.push({ file, reason: String(error) });
		}
	}
	const repeated = new Map<string, { file: string; line: number }>();
	const hit = (file: string, line: number, check: string, detail: string) =>
		report.candidates.push({ file, line, check, detail });
	for (const [file, text] of texts) {
		const type = kinds.get(file) ?? "instructions";
		const snapshot = join(
			workspace,
			"files",
			`${report.documents.length}${extname(file) || ".md"}`,
		);
		await writeFile(snapshot, text, { mode: 0o600 });
		const lines = text.split("\n");
		const lineCount = lines.length - Number(text.endsWith("\n"));
		const estimatedTokens = Math.ceil(
			text.replace(/([ -])\1{2,}/g, "$1").length / 4,
		);
		report.documents.push({
			file,
			kind: type,
			snapshot,
			lines: lineCount,
			estimatedTokens,
			sha256: createHash("sha256").update(text).digest("hex"),
			...(type === "shared-baseline" ? baseline : {}),
		});
		if (
			type === "extension-source" ||
			type === "shared-baseline" ||
			type === "hook-configuration"
		)
			continue;
		if (AGENTS.test(basename(file)) && lineCount > 200)
			hit(
				file,
				1,
				"size",
				"Over the guide's approximate 200-line recommendation; inspect what loads together before recommending a split.",
			);
		const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
		if (type === "skill") {
			if (!fm) hit(file, 1, "skill-metadata", "Missing frontmatter block.");
			const name = field(fm?.[1] ?? "", "name");
			const description = field(fm?.[1] ?? "", "description");
			if (
				!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) ||
				name.length > 64 ||
				name !== basename(dirname(file))
			)
				hit(
					file,
					1,
					"skill-metadata",
					"Check the skill name against the Agent Skills format and parent folder; Pi's own acceptance can differ.",
				);
			if (!description || description.length > 1024)
				hit(
					file,
					1,
					"skill-metadata",
					"Description is absent or exceeds the Agent Skills format's 1024-character limit.",
				);
			else if (
				!/\b(when|before|after|use (?:it |this )?for)\b/i.test(description)
			)
				hit(
					file,
					1,
					"skill-trigger",
					"Description may not say when to use the skill; read it before reporting.",
				);
			const body = fm ? text.slice(fm[0].length) : text;
			if (body.split("\n").length - Number(body.endsWith("\n")) > 500)
				hit(
					file,
					1,
					"size",
					"Skill body exceeds the approximate 500-line recommendation, not a format limit.",
				);
		}
		if (
			type === "skill-reference" &&
			lineCount > 100 &&
			!/^(?:#{1,6}\s+)?(?:contents|table of contents)\b/im.test(
				lines.slice(0, 20).join("\n"),
			)
		)
			hit(
				file,
				1,
				"contents",
				"Long skill reference may lack a contents list near the top; verify its structure.",
			);
		for (const [index, line] of prose(text).entries()) {
			const plain = line.replace(/`[^`]*`/g, "");
			if (
				/\b(CRITICAL|IMPORTANT|MUST|NEVER|ALWAYS|DO NOT|WARNING|REQUIRED)\b|⚠️|🚨/.test(
					plain,
				)
			)
				hit(
					file,
					index + 1,
					"emphasis",
					"Strong emphasis outside a code fence; check whether it is deliberate and necessary.",
				);
			if (/\b(should|currently|recently|as of|for now|nowadays)\b/i.test(plain))
				hit(
					file,
					index + 1,
					"wording",
					"Potentially ambiguous or time-sensitive wording; context may justify it.",
				);
			const normalized = line
				.toLowerCase()
				.replace(/[^\p{L}\p{N}]+/gu, " ")
				.trim();
			if (normalized.split(" ").length >= 7) {
				const previous = repeated.get(normalized);
				if (previous)
					hit(
						file,
						index + 1,
						"duplicate",
						`Same prose line as ${previous.file}:${previous.line}; check whether both apply to the same task before consolidating.`,
					);
				else repeated.set(normalized, { file, line: index + 1 });
			}
			const links = markdownLinks(line);
			const literals = backtickedPaths(line);
			for (const raw of new Set([...links, ...literals])) {
				const ref = await resolveRef(file, raw, links.includes(raw));
				if (!ref || ref.path === null) continue;
				if (!files.has(ref.path))
					hit(
						file,
						index + 1,
						"reference",
						`Unresolved local reference ${JSON.stringify(raw)}; check aliases, examples, and generated files.`,
					);
				else if (
					ref.fragment &&
					/\.md$/i.test(ref.path) &&
					texts.has(ref.path) &&
					!anchors(texts.get(ref.path) ?? "").has(ref.fragment)
				)
					hit(
						file,
						index + 1,
						"heading",
						`Heading fragment ${JSON.stringify(raw)} was not found by the ATX-heading check; verify other Markdown syntax or explicit anchors.`,
					);
			}
		}
	}
	await writeFile(
		join(workspace, "inventory.json"),
		`${JSON.stringify(report, null, 2)}\n`,
		{ mode: 0o600 },
	);
	return report;
}

if (
	process.argv[1] &&
	(await realpath(process.argv[1]).catch(() => null)) ===
		(await realpath(fileURLToPath(import.meta.url)))
) {
	try {
		if (process.argv.length > 3)
			throw new Error(
				"Usage: node --experimental-strip-types checks.ts [directory]",
			);
		const root = await reviewRoot(process.cwd(), process.argv[2]);
		const report = await runChecks(root);
		console.log(
			JSON.stringify(
				{
					root,
					documents: report.documents.length,
					candidates: report.candidates.length,
					inventory: join(report.workspace, "inventory.json"),
				},
				null,
				2,
			),
		);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
