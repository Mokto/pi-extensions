/**
 * System python is often years behind the project (3.9 vs 3.14). Models then
 * flag valid new syntax as a SyntaxError / Python 2 leftover — the recurring
 * case is unparenthesized `except E1, E2:` (PEP 758). Rewrite compile/parse
 * invocations in place so the result is still useful (same as the find prune).
 *
 * Bare `python3 -c` JSON/text one-liners are left alone.
 */
const PYTHON_SYNTAX_CHECK_RE =
	/(?:-m\s+(?:py_compile|compileall|ast)\b|\bcompile\s*\(|\bast\.parse\b)/;

/**
 * Left-first: keep `uv run python` and venv paths, rewrite system python.
 * Trailing `(?=\s)` so we don't clip `python3.14` mid-token incorrectly —
 * versioned names are consumed by `(?:3(?:\.\d+)?)?`.
 */
const PYTHON_INVOCATION_RE =
	/(?:uv\s+run\s+python(?:3(?:\.\d+)?)?|(?:\.venv|venv)\/bin\/python(?:3(?:\.\d+)?)?|\/(?:usr\/(?:local\/)?bin|opt\/homebrew\/bin)\/python(?:3(?:\.\d+)?)?|\bpython(?:3(?:\.\d+)?)?)(?=\s)/g;

export function rewritePythonSyntaxCheck(command: string): string {
	if (!PYTHON_SYNTAX_CHECK_RE.test(command)) return command;
	return command.replace(PYTHON_INVOCATION_RE, (match) => {
		if (
			match.startsWith("uv ") ||
			match.includes(".venv/") ||
			match.includes("venv/")
		) {
			return match;
		}
		return "uv run python";
	});
}
