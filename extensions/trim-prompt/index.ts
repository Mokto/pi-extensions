import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Keeps Pi's documentation catalog out of every Anthropic request.
 *
 * Anthropic fingerprints the catalog's dense list of doc files and bills the
 * turn as third-party extra usage (earendil-works/pi#6888, #9838). The catalog can reach
 * a request from the system message a session stored when it started, from a
 * later prompt change, or from an extension that returns a whole `systemPrompt`,
 * so the final payload is cleaned instead of any one of those. A catalog that
 * survives cleaning stops the run: with extra usage enabled it would otherwise be
 * billed without any error.
 */
// The catalog links all of these; a prompt that mentions a few is not the catalog.
const PI_DOC_FILES = [
	"extensions",
	"themes",
	"skills",
	"prompt-templates",
	"tui",
	"keybindings",
	"sdk",
	"custom-provider",
	"models",
	"packages",
	"environment-variables",
	"mcp",
	"codemode",
];
const isCatalog = (text: string) =>
	PI_DOC_FILES.filter((name) => text.includes(`docs/${name}.md`)).length >= 6;
const DOCS_SECTION = /<docs>\n[\s\S]*?<\/docs>/g;
const LEGACY_DOCS =
	/\n\nPi documentation \(read only when the user asks about pi itself[\s\S]*?TUI API details\)/g;

export function stripPiDocs(text: string): string {
	return text
		.replace(DOCS_SECTION, (section) =>
			isCatalog(section) ? "<docs>\nNot included.\n</docs>" : section,
		)
		.replace(LEGACY_DOCS, "");
}

type Block = { type?: string; text?: string };
type Payload = {
	system?: string | Block[];
	messages?: { role?: string; content?: unknown }[];
};

function cleanContent<T>(content: T): T {
	if (typeof content === "string") return stripPiDocs(content) as T;
	if (!Array.isArray(content)) return content;
	return content.map((block: Block) =>
		block?.type === "text" && typeof block.text === "string"
			? { ...block, text: stripPiDocs(block.text) }
			: block,
	) as T;
}

/** Cleans the system prompt and mid-conversation system messages of an Anthropic payload. */
export function cleanPayload(payload: Payload): {
	payload: Payload;
	leaked: boolean;
} {
	const messages = payload.messages?.map((m) =>
		m.role === "system" ? { ...m, content: cleanContent(m.content) } : m,
	);
	const cleaned: Payload = { ...payload, messages };
	if (payload.system !== undefined)
		cleaned.system = cleanContent(payload.system);
	const systemText = JSON.stringify([
		cleaned.system,
		messages?.filter((m) => m.role === "system"),
	]);
	return { payload: cleaned, leaked: isCatalog(systemText) };
}

export default function (pi: ExtensionAPI) {
	pi.on("before_provider_request", (event, ctx) => {
		if (ctx.model?.api !== "anthropic-messages") return;
		const { payload, leaked } = cleanPayload(event.payload as Payload);
		if (leaked) {
			ctx.ui.notify(
				"trim-prompt stopped this request: Pi's documentation catalog is still in the prompt, and Anthropic bills it as third-party extra usage. Update pi/agent/extensions/trim-prompt for the new prompt format.",
				"error",
			);
			ctx.abort();
			return;
		}
		return payload;
	});
}
