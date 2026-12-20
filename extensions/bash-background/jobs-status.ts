export const STATUS_KEY = "background-jobs";
export const LIST_STATUS_KEY = "background-jobs-list";
const LIST_CHANNEL = "processes:request:list";
const CHANGE_CHANNELS = [
	"processes:started",
	"processes:ended",
	"processes:changed",
];
const LIVE = new Set(["running", "terminating", "terminate_timeout"]);

type Job = {
	name?: string;
	status: string;
	wake?: {
		exitAttention: { success: string; failure: string };
		watches: { fired?: boolean }[];
	};
};

/**
 * Jobs the agent is waiting on: live, and an exit wakes it. Agents put error
 * watches on batch jobs too, so a watch alone doesn't make a job a server; one
 * that fired does (a readiness line), since a server may then run forever.
 * pi-processes lists no `wake` until it registers the process's notify
 * options, a tick after announcing it, so a job without one doesn't count yet.
 */
export function awaitedJobs(list: Job[]): Job[] {
	return list.filter((p) => {
		if (!LIVE.has(p.status)) return false;
		return (
			p.wake !== undefined &&
			!p.wake.watches.some((w) => w.fired) &&
			(p.wake.exitAttention.success === "turn" ||
				p.wake.exitAttention.failure === "turn")
		);
	});
}

export function statusText(n: number): string | undefined {
	return n > 0 ? `${n} background job${n > 1 ? "s" : ""} running` : undefined;
}

/**
 * Every live job, servers included, one `• name` line each. pi-acp lists them in
 * Zed's plan panel; pi's own footer folds the lines into one.
 */
export function listText(list: Job[]): string | undefined {
	const names = list
		.filter((p) => LIVE.has(p.status))
		.map((p) => `• ${p.name ?? "job"}`);
	return names.length ? names.join("\n") : undefined;
}

type Bus = {
	emit: (channel: string, payload: unknown) => void;
	on: (channel: string, handler: () => void) => () => void;
};

/**
 * Keeps the `background-jobs` status set while awaited jobs run. pi-acp keeps
 * Zed's turn open while it is set; without it Zed thinks the chat is done once
 * the agent ends its turn to wait. After the last job ends the status lingers
 * `graceMs`, so it can't clear before pi-processes queues the exit wake-up
 * (a tick later): the turn would end just before the agent resumes.
 * Registering notify options and a watch firing emit no event, so a poll
 * every `pollMs` catches a job whose watch fired, and an event refreshes
 * on the next tick, once the job's notify options are registered.
 */
export function trackJobs(
	events: Bus,
	setStatus: (text: string | undefined) => void,
	{
		graceMs = 1000,
		pollMs = 1000,
		setList = (_text: string | undefined) => {},
	} = {},
) {
	let shown: string | undefined;
	let listShown: string | undefined;
	const showList = (text: string | undefined) => {
		if (text === listShown) return;
		listShown = text;
		setList(text);
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	const set = (text: string | undefined) => {
		if (text === shown) return;
		shown = text;
		setStatus(text);
	};
	const refresh = (afterGrace = false) => {
		let list: Job[] = [];
		events.emit(LIST_CHANNEL, { reply: (l: Job[]) => (list = l) });
		showList(listText(list));
		const text = statusText(awaitedJobs(list).length);
		if (text || !shown || afterGrace) {
			clearTimeout(timer);
			timer = undefined;
			return set(text);
		}
		if (timer) return;
		timer = setTimeout(() => refresh(true), graceMs);
		timer.unref();
	};
	const offs = CHANGE_CHANNELS.map((c) =>
		events.on(c, () => setImmediate(() => refresh())),
	);
	const poll = setInterval(() => refresh(), pollMs);
	poll.unref();
	return () => {
		for (const off of offs) off();
		clearInterval(poll);
		clearTimeout(timer);
		set(undefined);
		showList(undefined);
	};
}
