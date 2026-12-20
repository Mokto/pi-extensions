import assert from "node:assert/strict";
import { test } from "node:test";
import { crossBranchPush } from "./git-push.ts";
import bashGuard from "./index.ts";
import { rewritePythonSyntaxCheck } from "./python-syntax.ts";
import { blocksSshAdd } from "./ssh-add.ts";

function guard(tools = ["bash", "process"], hasUI = true) {
	const handlers = new Map();
	bashGuard({
		on: (name: string, handler: unknown) => handlers.set(name, handler),
		getActiveTools: () => tools,
		setActiveTools: (names: string[]) => {
			tools = names;
		},
	} as never);
	handlers.get("session_start")({}, { hasUI });
	return (command: string, toolName = "bash") => {
		const input = { command, action: "start" };
		const result = handlers.get("tool_call")({ toolName, input });
		return result?.block ? "blocked" : input.command;
	};
}

test("removes the process tool where nothing could be woken by it", () => {
	let tools = ["bash", "process"];
	const handlers = new Map();
	bashGuard({
		on: (name: string, handler: unknown) => handlers.set(name, handler),
		getActiveTools: () => tools,
		setActiveTools: (names: string[]) => {
			tools = names;
		},
	} as never);
	handlers.get("session_start")({}, { hasUI: true });
	assert.deepEqual(tools, ["bash", "process"]);
	handlers.get("session_start")({}, { hasUI: false });
	assert.deepEqual(tools, ["bash"]);
	tools = ["process"];
	handlers.get("session_start")({}, { hasUI: true });
	assert.deepEqual(tools, []);
});

test("background commands get the same safeguards as foreground commands", () => {
	const run = guard();
	for (const command of [
		"ssh-add -D",
		"git push origin HEAD:other",
		"python3 -m py_compile foo.py",
	]) {
		assert.notEqual(run(command, "process"), command);
		assert.equal(run(command, "process"), run(command));
	}
});

test("rewrites system python compile/parse to uv run python", () => {
	assert.equal(
		rewritePythonSyntaxCheck("python3 -m py_compile src/foo.py"),
		"uv run python -m py_compile src/foo.py",
	);
	assert.equal(
		rewritePythonSyntaxCheck("python -m compileall src"),
		"uv run python -m compileall src",
	);
	assert.equal(
		rewritePythonSyntaxCheck("python3.9 -m ast foo.py"),
		"uv run python -m ast foo.py",
	);
	assert.equal(
		rewritePythonSyntaxCheck(
			"python3 -c \"import ast; ast.parse(open('x').read())\"",
		),
		"uv run python -c \"import ast; ast.parse(open('x').read())\"",
	);
	assert.equal(
		rewritePythonSyntaxCheck("python3 -c \"compile(src, 'x', 'exec')\""),
		"uv run python -c \"compile(src, 'x', 'exec')\"",
	);
	assert.equal(
		rewritePythonSyntaxCheck("/usr/bin/python3 -m py_compile x.py"),
		"uv run python -m py_compile x.py",
	);
	assert.equal(
		rewritePythonSyntaxCheck("/opt/homebrew/bin/python3 -m py_compile x.py"),
		"uv run python -m py_compile x.py",
	);
	assert.equal(
		rewritePythonSyntaxCheck("cd src && python3 -m py_compile a.py"),
		"cd src && uv run python -m py_compile a.py",
	);
});

test("leaves project interpreters and non-parse python3 alone", () => {
	assert.equal(
		rewritePythonSyntaxCheck("uv run python -m py_compile x.py"),
		"uv run python -m py_compile x.py",
	);
	assert.equal(
		rewritePythonSyntaxCheck("uv run python3 -m py_compile x.py"),
		"uv run python3 -m py_compile x.py",
	);
	assert.equal(
		rewritePythonSyntaxCheck(".venv/bin/python -m py_compile x.py"),
		".venv/bin/python -m py_compile x.py",
	);
	assert.equal(
		rewritePythonSyntaxCheck("venv/bin/python -m py_compile x.py"),
		"venv/bin/python -m py_compile x.py",
	);
	assert.equal(
		rewritePythonSyntaxCheck('python3 -c "import json; print(json.dumps(d))"'),
		'python3 -c "import json; print(json.dumps(d))"',
	);
	assert.equal(
		rewritePythonSyntaxCheck("python3 scripts/sync.py"),
		"python3 scripts/sync.py",
	);
});

test("blocks pushing commits under another branch name", () => {
	// The command behind acme/app#1 being marked merged.
	assert.equal(
		crossBranchPush(
			'cd app2; T="https://x@github.com/acme/app.git"; git push -q "$T" HEAD:refs/heads/alice/filter-header-keyboard 2>&1 | grep -v remote',
		),
		"HEAD:refs/heads/alice/filter-header-keyboard",
	);
	assert.equal(crossBranchPush("git push origin top:bottom"), "top:bottom");
	assert.equal(
		crossBranchPush(
			"git -C repo push --force-with-lease -o ci.skip origin +feat/a:feat/b",
		),
		"+feat/a:feat/b",
	);
	assert.equal(crossBranchPush("git push origin @:main"), "@:main");
	assert.equal(
		crossBranchPush("git status && git push origin HEAD:feat/a"),
		"HEAD:feat/a",
	);
});

test("lets same-name, tag and delete pushes through", () => {
	for (const cmd of [
		"git push",
		"git push -u origin HEAD",
		"git push origin feat/a",
		// Remotes can contain a colon; git reads the first argument as the remote.
		"git push git@github.com:acme/app.git feat/a",
		"git push -o ci.skip git@github.com:acme/app.git feat/a",
		"git push feat/a:feat/b",
		"git push --repo origin top:bottom",
		"git push origin feat/a:feat/a",
		"git push origin refs/heads/feat/a:refs/heads/feat/a",
		"git push origin :old-branch",
		"git push origin v1.2:refs/tags/v1.2",
		"git commit -m 'git push a:b' && git push origin feat/a",
		"git checkout feat/b && git merge feat/a",
	])
		assert.equal(crossBranchPush(cmd), null, cmd);
});

test("allows listing agent keys but blocks loading or changing them", () => {
	assert.equal(blocksSshAdd("ssh-add -L | grep GlobalSshKey"), false);
	assert.equal(blocksSshAdd("ssh-add -l"), false);
	assert.equal(blocksSshAdd("ssh-add -L"), false);
	assert.equal(blocksSshAdd("echo hi; ssh-add -l && ls"), false);
	assert.equal(blocksSshAdd("ssh-add ~/.ssh/id_ed25519"), true);
	assert.equal(blocksSshAdd("ssh-add -D"), true);
	assert.equal(blocksSshAdd("ssh-add -l 2>/dev/null"), false);
	assert.equal(blocksSshAdd("ssh-add -L > keys.txt"), false);
	assert.equal(blocksSshAdd("ssh-add -l\nls"), false);
	assert.equal(blocksSshAdd("ssh-add -lL"), true);
	assert.equal(blocksSshAdd("ssh-add -l -D"), true);
	assert.equal(blocksSshAdd("ssh-add -L ~/.ssh/key"), true);
	assert.equal(blocksSshAdd("ssh-add -l\nssh-add key"), true);
	assert.equal(blocksSshAdd("ssh-add -L; ssh-add key"), true);
	assert.equal(blocksSshAdd("ssh-agent -s && ssh-add"), true);
});
