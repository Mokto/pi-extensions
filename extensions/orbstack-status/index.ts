import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isBashToolResult } from "@earendil-works/pi-coding-agent";
import { isDockerSockDownError, ORBSTACK_STATUS_NOTE } from "./detect.ts";

export default function (pi: ExtensionAPI) {
	pi.on("tool_result", async (event) => {
		if (!isBashToolResult(event) || !event.isError) return;

		const text = event.content
			.map((c) => (c.type === "text" ? c.text : ""))
			.join("");
		if (!isDockerSockDownError(text)) return;

		return {
			content: [
				...event.content,
				{ type: "text", text: `\n${ORBSTACK_STATUS_NOTE}` },
			],
		};
	});
}
