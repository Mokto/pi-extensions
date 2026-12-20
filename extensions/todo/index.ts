import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { deliverAndWait } from "../shared/deliver.ts";
import { CARRY_OVER, carryOverText, latestPlan, TOOL } from "./latest-plan.ts";

export default function todo(pi: ExtensionAPI): void {
	pi.registerTool({
		name: TOOL,
		label: "Update plan",
		// Off until /todo turns it on, so threads without a list don't pay for this description.
		exposure: "deferred",
		description:
			'Show a to-do list for this thread in the panel above the user\'s message field. Use it only after the user turned the list on with /todo, and keep it current until they turn it off with /todo off. If the user asks in words to start or stop a list, point them to /todo or /todo off instead.\n\nThe list holds what is still open, not your work steps. Rows, in this order: each decision or answer the user owes, as a question ending in "?", removed once they answer; a step someone else owes, their name first ("Théo: review #30"), only when it blocks the work; each outcome the task must still deliver, in the order you will do them, as a short instruction naming what the user would check. Mark the outcome you are working on in_progress. Mark an outcome completed when it is finished: the panel shows it checked off until the user\'s next message, then clears it, so leave completed rows out of every update after that message.\n\nSend the whole list, goal included, every time. Update only when a row\'s status or the list itself changes. While you work, send the update in the same response as your next tool call. When your reply ends, nothing is in_progress. When you finish, send the last update first and write your reply to the user after it, as your final message. An empty plan with no goal clears the panel and turns the list off: send it only for /todo off.\n\nEach row is one line, cut off at the panel\'s edge with the full text on hover, so put the key words first: sentence case, specific enough to recognize on its own, ideally under 72 characters. The goal is a command naming the outcome the thread works toward, like a pull request title. Example from an unrelated thread:\n- goal: Make checkout retry failed card payments\n- How many retries: 1 or 3? (3 doubles the wait)\n- Retry a declined card after 5 s\n- Show "Payment failed, try another card" after the last retry',
		parameters: Type.Object({
			goal: Type.Optional(
				Type.String({
					description:
						"A command naming the outcome, like a pull request title. Keep it word for word unless the goal changes.",
				}),
			),
			plan: Type.Array(
				Type.Object({
					step: Type.String({
						description:
							"An open question for the user, a blocking step someone else owes, or an outcome still to deliver; key words first",
					}),
					status: Type.Union([
						Type.Literal("pending"),
						Type.Literal("in_progress"),
						Type.Literal("completed"),
					]),
				}),
				{
					description:
						"Open rows, plus outcomes finished since the user's last message; at most one in_progress",
					maxItems: 12,
				},
			),
		}),
		async execute(_toolCallId, params) {
			const off = !params.goal && params.plan.length === 0;
			if (off) pi.setActiveTools(pi.getActiveTools().filter((t) => t !== TOOL));
			return {
				content: [
					{
						type: "text",
						text: off ? "List cleared and turned off." : "Plan updated.",
					},
				],
				details: undefined,
			};
		},
	});

	pi.registerCommand("todo", {
		description:
			"Keep a to-do list for this thread, shown above Zed's message box. Optionally list what goes on it; /todo off clears it.",
		handler: async (args, ctx) => {
			const active = pi.getActiveTools();
			if (!active.includes(TOOL)) pi.setActiveTools([...active, TOOL]);
			const wanted = args.trim();
			if (wanted === "off") {
				await deliverAndWait(
					pi,
					ctx,
					`The user ran /todo off. Turn the to-do list off: call ${TOOL} with no goal and an empty plan, then say in one sentence that the list is off.`,
				);
				return;
			}
			await deliverAndWait(
				pi,
				ctx,
				wanted
					? `The user ran /todo. Keep a to-do list for this thread with ${TOOL}: ${wanted}. Don't start the open items: call ${TOOL}, then confirm the list in one sentence.`
					: `The user ran /todo. Keep a to-do list for this thread with ${TOOL}. Build it from the conversation so far: the goal, a question for each decision waiting on the user, and the outcomes still to deliver (leave out finished ones). Don't start the open items: call ${TOOL}, then confirm the list in one sentence.`,
			);
		},
	});

	// Compaction summarizes the last update_plan call away, leaving the model a paraphrase and pi-acp
	// (which only sees post-compaction messages) nothing to show on reopen; put the exact list back.
	pi.on("session_compact", (_event, ctx) => {
		const plan = latestPlan(ctx.sessionManager.getBranch());
		if (!plan || (!plan.goal && !plan.plan.length)) return;
		pi.sendMessage({
			customType: CARRY_OVER,
			content: carryOverText(plan),
			display: false,
			details: plan,
		});
	});
}
