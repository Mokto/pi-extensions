import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export function localTimeNote(now = new Date()): string | undefined {
	const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
	if (/^(Etc\/)?(UTC|GMT|Unknown)$/.test(tz)) return undefined;
	const offset = new Intl.DateTimeFormat("en-US", {
		timeZone: tz,
		timeZoneName: "longOffset",
	})
		.formatToParts(now)
		.find((p) => p.type === "timeZoneName")?.value;
	return `The user's timezone is ${tz} (${offset ?? "unknown offset"}). Logs and tool output are usually in UTC: convert any clock time you tell the user to local time, and read times the user gives you as local.`;
}

export default function (pi: ExtensionAPI) {
	pi.on("before_agent_start", async (event) => {
		const note = localTimeNote();
		if (note) event.systemPromptOptions.sections.local_time = note;
	});
}
