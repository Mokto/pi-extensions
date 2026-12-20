import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.on("before_agent_start", (event, ctx) => {
		const sections = event.systemPromptOptions.sections;
		const provider = ctx.model?.provider;
		if (provider === "openai" || provider === "openai-codex") {
			sections.openai_persistence =
				"For action requests, continue until the requested work and relevant verification are complete, or a concrete blocker requires user input. A diagnosis, plan, or progress update is not completion. Take the next safe step within the authorized scope instead of asking whether to proceed. Ask only when required permission, missing information, or a consequential ambiguity blocks progress. When a request combines implementation instructions with a question, carry out the clearly requested changes and answer the question alongside the result. Only treat the request as discussion-only when the user asks for advice or planning without requesting changes. Respect explicit requests to pause or stop.";
		} else {
			delete sections.openai_persistence;
		}
	});
}
