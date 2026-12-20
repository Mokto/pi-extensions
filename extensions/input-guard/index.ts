import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isExtensionSubprocess } from "../shared/extension-subprocess.ts";

const LARGE_INPUT_CHARS = 32_000;

const SCROLLBACK_MARKERS: RegExp[] = [
	/^↳ [\d,]+ tokens · \d+(?:\.\d+)?%$/m,
	/^Thought for \d+s$/m,
	/^Tool call \(/m,
	/^Tool result \(/m,
	/Context nearing limit, running automatic compaction/i,
	/Automatic compaction finished/i,
	/^Thinking…$/m,
	/^Working…/m,
	/^Interrupted$/m,
	/^✻$/m,
	/^Investigating the branch changes/m,
	/^Picking up from the prior session/m,
];

const TOOL_CARD_BLOCK_RE =
	/^(?:Bash|Read|Grep|Glob|Shell|Find)\s*\n[\s\S]*?(?:\(no output\)|Read test_|cd \/Users\/)/m;

function countScrollbackMarkers(text: string): number {
	return SCROLLBACK_MARKERS.reduce(
		(count, pattern) => count + (pattern.test(text) ? 1 : 0),
		0,
	);
}

const HIGH_CONFIDENCE_SCROLLBACK_MARKERS: RegExp[] = [
	/^↳ [\d,]+ tokens · /m,
	/Context nearing limit, running automatic compaction/i,
];

export function looksLikeTuiScrollback(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) return false;
	const markers = countScrollbackMarkers(trimmed);
	if (trimmed.length > LARGE_INPUT_CHARS) return markers >= 1;
	return markers >= 2;
}

export function isPollutedUserInput(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) return false;
	if (
		HIGH_CONFIDENCE_SCROLLBACK_MARKERS.some((pattern) => pattern.test(trimmed))
	)
		return true;
	return looksLikeTuiScrollback(trimmed);
}

export function shouldRecordJournalIntent(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed || trimmed.startsWith("/")) return false;
	return !isPollutedUserInput(trimmed);
}

function isLikelyUserParagraph(block: string): boolean {
	const trimmed = block.trim();
	if (!trimmed || trimmed.length > 8_000) return false;
	if (trimmed.startsWith("/")) return false;
	if (countScrollbackMarkers(trimmed) > 0) return false;
	if (TOOL_CARD_BLOCK_RE.test(trimmed)) return false;
	if (/^<(?:ghe|github)_content\b/i.test(trimmed)) return false;
	if (
		/^(?:cd|git|npm|pnpm|yarn|python|node|uv run|gh|curl|kubectl|docker)\b/i.test(
			trimmed,
		)
	)
		return false;
	if (/^(?:Bash|Read|Grep|Glob|Shell|Find|Write|Edit)\b/i.test(trimmed))
		return false;
	if (/^\/(?:Users|home)\//.test(trimmed) && !/\s/.test(trimmed.slice(12)))
		return false;
	return true;
}

export function extractLatestUserIntent(text: string): string {
	const blocks = text
		.split(/\n{2,}/)
		.map((block) => block.trim())
		.filter(Boolean);
	for (let index = blocks.length - 1; index >= 0; index -= 1) {
		const block = blocks[index];
		if (isLikelyUserParagraph(block)) return block;
	}
	const lines = text
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		const line = lines[index];
		if (line.length > 0 && line.length <= 2_000 && isLikelyUserParagraph(line))
			return line;
	}
	return text.slice(-2_000).trim();
}

export function sanitizePollutedUserInput(text: string): {
	text: string;
	sanitized: boolean;
	reason?: string;
} {
	const trimmed = text.trim();
	if (!trimmed) return { text: trimmed, sanitized: false };

	if (!isPollutedUserInput(trimmed)) return { text: trimmed, sanitized: false };

	const extracted = extractLatestUserIntent(trimmed);
	if (!extracted) {
		return {
			text: "I pasted chat scrollback by mistake. Please ignore prior assistant/tool output and wait for my next message.",
			sanitized: true,
			reason: "empty-after-extraction",
		};
	}

	return {
		text: extracted,
		sanitized: true,
		reason: "tui-scrollback",
	};
}

export default function inputGuard(pi: ExtensionAPI): void {
	pi.on("input", (event, ctx) => {
		// pi tags an extension-injected prompt with source "extension"; that text
		// was never typed by anyone, so it must not be sanitized as user input.
		// Load-bearing for extension subprocesses: they dispatch prompts far larger
		// than a person types, and this guard would reduce one to a fragment of itself.
		if (event.source === "extension" || isExtensionSubprocess()) return;
		const result = sanitizePollutedUserInput(event.text);
		if (!result.sanitized) return;

		ctx.ui.notify(
			`input-guard: stripped input looked like TUI/chat scrollback; kept ${result.text.length.toLocaleString()} chars of likely user intent`,
			"warning",
		);
		return { action: "transform", text: result.text, images: event.images };
	});
}
