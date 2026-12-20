/**
 * Finds a `git push` that publishes commits under a branch name other than
 * their own (`HEAD:other`, `a:b`). When the target is a stacked PR's base
 * branch, GitHub sees that PR's commits land in its base and marks it merged,
 * by the pusher, and deletes its branch; a merged PR can't be reopened.
 * `HEAD:x` is refused even when x is the current branch: a checkout running
 * in parallel can move HEAD before the push reads it (acme/app#1).
 *
 * Returns the offending refspec, or null.
 */
const OPTS_WITH_VALUE = new Set([
	"-o",
	"--push-option",
	"--repo",
	"--exec",
	"--receive-pack",
]);
const GIT_OPTS_WITH_VALUE = new Set([
	"-C",
	"-c",
	"--git-dir",
	"--work-tree",
	"--namespace",
]);

const branch = (ref: string) => ref.replace(/^refs\/heads\//, "");
const unquote = (token: string) => token.replace(/^(['"])(.*)\1$/, "$2");

function pushArgs(tokens: string[]): string[] | null {
	let i = tokens.indexOf("git") + 1;
	if (i === 0) return null;
	while (tokens[i]?.startsWith("-"))
		i += GIT_OPTS_WITH_VALUE.has(tokens[i]) ? 2 : 1;
	if (tokens[i] !== "push") return null;
	const args: string[] = [];
	for (
		let j = i + 1;
		j < tokens.length;
		j += OPTS_WITH_VALUE.has(tokens[j]) ? 2 : 1
	)
		if (!tokens[j].startsWith("-")) args.push(tokens[j]);
	return args;
}

// ponytail: reads the command text, not a shell parse. Quotes don't protect
// separators (a commit message holding "; git push a:b" is falsely blocked),
// and variables, `bash -c` and `$(...)` get past it. It catches agent slips,
// not a determined push; a git pre-push hook is the upgrade if that's ever
// needed.
export function crossBranchPush(command: string): string | null {
	for (const segment of command.split(/&&|\|\||[;|\n()]/)) {
		const args = pushArgs(segment.trim().split(/\s+/).map(unquote));
		// The first argument is the remote, even when it contains a colon.
		for (const refspec of args?.slice(1) ?? []) {
			const [src, dst] = refspec.replace(/^\+/, "").split(":");
			if (!src || dst === undefined) continue;
			if (dst.startsWith("refs/") && !dst.startsWith("refs/heads/")) continue;
			if (branch(src) !== branch(dst)) return refspec;
		}
	}
	return null;
}
