import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanPayload, stripPiDocs } from "./index.ts";

// Built at runtime so this file's own diff never reads as the catalog.
const LIST = [
	"extensions",
	"themes",
	"skills",
	"sdk",
	"custom-provider",
	"packages",
]
	.map((name) => `docs/${name}.md`)
	.join(", ");
const CATALOG = `<docs>\nPi documentation\n- When asked about: ${LIST}\n</docs>`;

test("replaces the docs section that holds the catalog", () => {
	assert.equal(
		stripPiDocs(`Rules.\n\n${CATALOG}\n\n<cwd>\n/x\n</cwd>`),
		"Rules.\n\n<docs>\nNot included.\n</docs>\n\n<cwd>\n/x\n</cwd>",
	);
});

test("leaves a docs block without the catalog alone", () => {
	const text = "<docs>\nOur API docs live in /docs.\n</docs>";
	assert.equal(stripPiDocs(text), text);
});

test("removes the pre-0.86 untagged catalog", () => {
	const text =
		"Rules.\n\nPi documentation (read only when the user asks about pi itself, extensions, TUI API details)\nRest.";
	assert.equal(stripPiDocs(text), "Rules.\nRest.");
});

test("cleans the system prompt and mid-conversation system messages, not user text", () => {
	const user = { role: "user", content: [{ type: "text", text: CATALOG }] };
	const { payload, leaked } = cleanPayload({
		system: [{ type: "text", text: `Head.\n\n${CATALOG}` }],
		messages: [
			user,
			{ role: "system", content: [{ type: "text", text: CATALOG }] },
		],
	});
	assert.equal(leaked, false);
	assert.doesNotMatch(JSON.stringify(payload.system), /custom-provider/);
	assert.doesNotMatch(JSON.stringify(payload.messages?.[1]), /custom-provider/);
	assert.deepEqual(payload.messages?.[0], user);
});

test("does not flag a prompt that mentions a few doc files", () => {
	const { leaked } = cleanPayload({
		system: "The diff touches docs/custom-provider.md and docs/packages.md",
	});
	assert.equal(leaked, false);
});

test("reports a catalog it cannot strip so the run is stopped", () => {
	const { leaked } = cleanPayload({
		system: `Untagged: ${LIST}`,
	});
	assert.equal(leaked, true);
});
