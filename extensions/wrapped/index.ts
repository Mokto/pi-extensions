import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	type ExtensionAPI,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { renderHtml, renderSummary } from "./render.ts";
import { collectStats, parsePeriod } from "./stats.ts";

export default function wrapped(pi: ExtensionAPI): void {
	pi.registerCommand("wrapped", {
		description:
			"pi Wrapped: your year of sessions, models, tools and tokens, read locally (/wrapped [year | all | 30d])",
		handler: async (args, ctx) => {
			let period: ReturnType<typeof parsePeriod>;
			try {
				period = parsePeriod(args ?? "", new Date());
			} catch (error) {
				ctx.ui.notify((error as Error).message, "error");
				return;
			}
			ctx.ui.notify(`Crunching pi Wrapped for ${period.label}…`, "info");

			const stats = await collectStats({
				piDir: join(getAgentDir(), "sessions"),
				claudeDir: join(homedir(), ".claude", "projects"),
				...period,
			});
			if (!stats.prompts) {
				ctx.ui.notify(`No pi sessions found for ${period.label}.`, "warning");
				return;
			}

			const dir = join(getAgentDir(), "wrapped");
			const file = join(dir, `wrapped-${period.slug}.html`);
			await mkdir(dir, { recursive: true });
			await writeFile(file, renderHtml(stats));
			await pi.exec(
				process.platform === "darwin" ? "open" : "xdg-open",
				[file],
				{ timeout: 5000 },
			);

			const summary = renderSummary(stats, file);
			if (ctx.mode === "tui")
				pi.sendMessage(
					{ customType: "wrapped", content: summary, display: true },
					{ triggerTurn: false },
				);
			else ctx.ui.notify(summary);
		},
	});
}
