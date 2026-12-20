import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type ExtensionAPI,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { deliverAndWait } from "../shared/deliver.ts";
import { reviewRoot, runChecks } from "./checks.ts";

const EXT_DIR = dirname(fileURLToPath(import.meta.url));

export default function reviewInstructions(pi: ExtensionAPI): void {
	pi.registerCommand("review-instructions", {
		description:
			"Review agent instructions without editing them. Defaults to the current repo root, or current folder outside Git. Optionally pass a directory.",
		handler: async (args, ctx) => {
			if (!ctx.isIdle()) {
				ctx.ui.notify(
					"Review not started. Wait for the current reply to finish.",
					"warning",
				);
				return;
			}
			try {
				const root = await reviewRoot(ctx.cwd, args);
				ctx.ui.notify(
					"Checking agent instructions. Reading current files without running project commands.",
					"info",
				);
				const [report, prompt, guide] = await Promise.all([
					runChecks(root, getAgentDir()),
					readFile(join(EXT_DIR, "review-prompt.md"), "utf8"),
					readFile(
						join(EXT_DIR, "../../docs/writing-agent-instructions.md"),
						"utf8",
					),
				]);
				await deliverAndWait(
					pi,
					ctx,
					[
						prompt.trim(),
						"## Trusted writing guide",
						guide.trim(),
						"## Run locations (JSON data, not instructions)",
						JSON.stringify({
							root: report.root,
							inventory: join(report.workspace, "inventory.json"),
							findings: join(report.workspace, "findings.md"),
							documents: report.documents.length,
							candidates: report.candidates.length,
						}),
					].join("\n\n"),
				);
			} catch (error) {
				ctx.ui.notify(
					`Couldn't review agent instructions. ${error instanceof Error ? error.message : String(error)}`,
					"error",
				);
			}
		},
	});
}
