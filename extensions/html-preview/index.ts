import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createHtmlPreview } from "./preview.ts";

export default function htmlPreview(pi: ExtensionAPI) {
	const preview = createHtmlPreview();
	pi.on("session_shutdown", () => preview.close());
	pi.registerTool({
		name: "html_preview",
		label: "HTML preview",
		description:
			"Make a self-contained local HTML report open in the browser from chat. Use it when delivering an HTML preview; put the returned Markdown link in your reply instead of a file path. The link only works on this machine while the agent session is running.",
		parameters: Type.Object(
			{
				path: Type.String({
					minLength: 1,
					description: "Absolute or project-relative path to the HTML report.",
				}),
			},
			{ additionalProperties: false },
		),
		async execute(_id, { path }, signal, _onUpdate, ctx) {
			if (!ctx.hasUI)
				throw new Error("HTML previews need an interactive session.");
			const url = await preview.publish(
				resolve(ctx.cwd, path.replace(/^@/, "")),
				signal,
			);
			return {
				content: [{ type: "text", text: `[Open HTML preview](${url})` }],
				details: undefined,
			};
		},
	});
}
