// Kept out of index.ts so plain `node --test` can import it without pi's typebox shim (as pr/repo.ts).

export const TOOL = "update_plan";
/** customType of the message that carries the list past a compaction; pi-acp reads it too. */
export const CARRY_OVER = "todo";

export type Plan = {
	goal?: string;
	plan: { step: string; status: "pending" | "in_progress" | "completed" }[];
};

type Entry = {
	type?: string;
	customType?: string;
	details?: unknown;
	message?: { role?: string; content?: unknown };
};

const STATUSES = ["pending", "in_progress", "completed"];

// pi stores a call whose arguments failed validation too; skipping it falls back to the list the tool last accepted.
const isPlan = (v: unknown): v is Plan => {
	const p = v as Partial<Plan> | null;
	return (
		Array.isArray(p?.plan) &&
		(p.goal === undefined || typeof p.goal === "string") &&
		p.plan.every(
			(s) => typeof s?.step === "string" && STATUSES.includes(s.status),
		)
	);
};

/** The newest list on the branch, including the parts a compaction took out of the model's context. */
export function latestPlan(branch: Entry[]): Plan | null {
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i];
		if (
			e.type === "custom_message" &&
			e.customType === CARRY_OVER &&
			isPlan(e.details)
		)
			return e.details;
		const content = e.message?.role === "assistant" ? e.message.content : null;
		if (!Array.isArray(content)) continue;
		for (let j = content.length - 1; j >= 0; j--) {
			const c = content[j];
			if (c?.type === "toolCall" && c.name === TOOL && isPlan(c.arguments))
				return c.arguments;
		}
	}
	return null;
}

const MARK = { completed: "done", in_progress: "in progress", pending: "open" };

export function carryOverText({ goal, plan }: Plan): string {
	return [
		`Your to-do list for this thread, as it stood before the conversation was summarized. Keep it current with ${TOOL}.`,
		...(goal ? [`Goal: ${goal}`] : []),
		...plan.map((s) => `- [${MARK[s.status] ?? "open"}] ${s.step}`),
	].join("\n");
}
