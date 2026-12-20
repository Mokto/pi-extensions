import { readFile } from "node:fs/promises";

type SessionEvent = {
	type: string;
	message?: {
		role: string;
		content?: Array<{ type: string; text?: string }>;
	};
};

/** Last assistant text block from a pi session JSONL file. */
export async function salvageSessionText(sessionPath: string): Promise<string> {
	try {
		const raw = await readFile(sessionPath, "utf8");
		let lastText = "";
		for (const line of raw.split("\n")) {
			if (!line.trim()) continue;
			let event: SessionEvent;
			try {
				event = JSON.parse(line) as SessionEvent;
			} catch {
				continue;
			}
			if (event.type !== "message" || event.message?.role !== "assistant") {
				continue;
			}
			const text = (event.message.content ?? [])
				.filter((c) => c.type === "text" && c.text)
				.map((c) => c.text!)
				.join("")
				.trim();
			if (text) lastText = text;
		}
		return lastText;
	} catch {
		return "";
	}
}
