import assert from "node:assert/strict";
import { test } from "node:test";
import { CHEAP_MODEL_IDS, modelFor, SCOUT_MODEL_IDS } from "./cheap-model.ts";

const sonnet = { provider: "anthropic", id: "claude-sonnet-5-5" };
const haiku = { provider: "anthropic", id: "claude-haiku-4-5" };
const sonnet46 = { provider: "anthropic", id: "claude-sonnet-4-6" };
const registry = (known: object[], authed: object[]) => ({
	find: (p: string, id: string) =>
		known.find(
			(m) =>
				(m as typeof sonnet).provider === p && (m as typeof sonnet).id === id,
		) as typeof sonnet | undefined,
	hasConfiguredAuth: (m: object) => authed.includes(m),
});

test("picks the cheap model on the session's provider", () => {
	assert.equal(
		modelFor(sonnet, registry([haiku], [haiku]), CHEAP_MODEL_IDS),
		haiku,
	);
});

test("keeps the session model when no cheap model is known or authenticated", () => {
	assert.equal(modelFor(sonnet, registry([], []), CHEAP_MODEL_IDS), sonnet);
	assert.equal(
		modelFor(sonnet, registry([haiku], []), CHEAP_MODEL_IDS),
		sonnet,
	);
	assert.equal(
		modelFor(
			{ provider: "openai", id: "gpt-6-luna" },
			registry([haiku], [haiku]),
			CHEAP_MODEL_IDS,
		).provider,
		"openai",
	);
});

test("scout skips haiku for a mid-tier model", () => {
	const both = registry([haiku, sonnet46], [haiku, sonnet46]);
	assert.equal(modelFor(sonnet, both, SCOUT_MODEL_IDS), sonnet46);
});
