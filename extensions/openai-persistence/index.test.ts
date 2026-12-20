import assert from "node:assert/strict";
import { test } from "node:test";
import type {
	BeforeAgentStartEvent,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import extension from "./index.ts";

test("adds the completion rule only for OpenAI and clears it after switching providers", () => {
	let beforeStart!: (
		event: BeforeAgentStartEvent,
		ctx: ExtensionContext,
	) => unknown;
	extension({
		on(name: string, handler: typeof beforeStart) {
			assert.equal(name, "before_agent_start");
			beforeStart = handler;
		},
	} as unknown as ExtensionAPI);

	const sections: Record<string, string> = { other: "Keep this section." };
	const event = {
		systemPromptOptions: { sections },
	} as unknown as BeforeAgentStartEvent;
	for (const provider of [
		"anthropic",
		"openai",
		"anthropic",
		"openai-codex",
		"cursor",
		"openai-codex",
		undefined,
	]) {
		const ctx = {
			model: provider ? { provider } : undefined,
		} as unknown as ExtensionContext;
		assert.equal(beforeStart(event, ctx), undefined);
		if (provider === "openai" || provider === "openai-codex") {
			assert.match(
				sections.openai_persistence,
				/A diagnosis, plan, or progress update is not completion/,
			);
			assert.match(
				sections.openai_persistence,
				/carry out the clearly requested changes and answer the question alongside the result/,
			);
			assert.match(
				sections.openai_persistence,
				/discussion-only when the user asks for advice or planning without requesting changes/,
			);
			assert.match(
				sections.openai_persistence,
				/Respect explicit requests to pause or stop/,
			);
		} else {
			assert.deepEqual(sections, { other: "Keep this section." });
		}
		assert.equal(sections.other, "Keep this section.");
	}
});
