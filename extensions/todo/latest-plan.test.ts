import assert from "node:assert/strict";
import { test } from "node:test";
import { carryOverText, latestPlan } from "./latest-plan.ts";

const call = (plan: unknown) => ({
	type: "message",
	message: {
		role: "assistant",
		content: [{ type: "toolCall", name: "update_plan", arguments: plan }],
	},
});
const older = { plan: [{ step: "Old", status: "pending" }] };
const newer = { goal: "Ship it", plan: [{ step: "New", status: "completed" }] };

test("latestPlan finds the newest list, whether from the tool or a carried-over message", () => {
	assert.deepEqual(
		latestPlan([call(older), { type: "compaction" }, call(newer)]),
		newer,
	);
	assert.deepEqual(
		latestPlan([
			call(older),
			{ type: "custom_message", customType: "todo", details: newer },
		]),
		newer,
	);
	assert.deepEqual(
		latestPlan([
			call(newer),
			{ type: "message", message: { role: "user", content: "go" } },
		]),
		newer,
	);
	assert.deepEqual(
		latestPlan([
			call(newer),
			{ type: "custom_message", customType: "todo", details: { broken: true } },
		]),
		newer,
	);
	assert.deepEqual(
		latestPlan([
			{ type: "custom_message", customType: "todo", details: older },
			call(newer),
		]),
		newer,
	);
	assert.equal(
		latestPlan([{ type: "message", message: { role: "user" } }]),
		null,
	);
});

test("latestPlan skips a list the tool would reject and falls back to the one before", () => {
	for (const bad of [
		{ plan: [null] },
		{ plan: ["Ship"] },
		{ plan: [{ step: "Ship", status: "done" }] },
		{ goal: 3, plan: [] },
	])
		assert.deepEqual(latestPlan([call(older), call(bad)]), older);
});

test("carryOverText lists the goal and each step with its status", () => {
	assert.equal(
		carryOverText({
			goal: "Ship it",
			plan: [
				{ step: "Build", status: "completed" },
				{ step: "Test", status: "in_progress" },
				{ step: "Release", status: "pending" },
			],
		}),
		"Your to-do list for this thread, as it stood before the conversation was summarized. Keep it current with update_plan.\nGoal: Ship it\n- [done] Build\n- [in progress] Test\n- [open] Release",
	);
});
