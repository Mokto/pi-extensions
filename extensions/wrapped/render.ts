import { type Counts, dayKey, type Stats } from "./stats.ts";

const WEEKDAYS = [
	"Monday",
	"Tuesday",
	"Wednesday",
	"Thursday",
	"Friday",
	"Saturday",
	"Sunday",
];
const DAY_MS = 86_400_000;

const esc = (s: string) =>
	s.replace(
		/[&<>"']/g,
		(c) =>
			({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
				c
			] ?? c,
	);

export function num(n: number): string {
	if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
	if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
	if (n >= 1e4) return `${(n / 1e3).toFixed(1)}k`;
	return n.toLocaleString("en-US");
}

const usd = (n: number) =>
	`$${n.toLocaleString("en-US", { maximumFractionDigits: n < 100 ? 2 : 0 })}`;
const hours = (ms: number) => `${(ms / 3_600_000).toFixed(1)}h`;
const pct = (n: number, of: number) =>
	of ? `${((100 * n) / of).toFixed(1)}%` : "0%";
const peak = (values: number[]) => values.indexOf(Math.max(...values));

function bars(counts: Counts, unit = ""): string {
	const max = counts[0]?.[1] ?? 1;
	return `<ol class="bars">${counts
		.map(
			([label, n]) =>
				`<li><span class="label">${esc(label)}</span><span class="bar" style="width:${(100 * n) / max}%"></span><span class="n">${num(n)}${unit}</span></li>`,
		)
		.join("")}</ol>`;
}

function slide(
	color: string,
	kicker: string,
	title: string,
	body: string,
): string {
	return `<section style="--bg:${color}"><p class="kicker">${kicker}</p><h2>${title}</h2>${body}</section>`;
}

function heatmap(s: Stats): string {
	const active = Object.keys(s.days).sort();
	if (!active.length) return "";
	const [y, m, d] = active[0].split("-").map(Number);
	const first = Math.max(s.start, new Date(y, m - 1, d).getTime());
	const last = Math.min(s.end - 1, Date.now());
	const max = Math.max(...Object.values(s.days));
	const cells: string[] = [];
	const lead = (new Date(first).getDay() + 6) % 7;
	for (let i = 0; i < lead; i++) cells.push(`<i class="pad"></i>`);
	for (let t = first; t <= last; t += DAY_MS) {
		const key = dayKey(t);
		const n = s.days[key] ?? 0;
		const level = n ? Math.ceil((4 * n) / max) : 0;
		cells.push(`<i class="l${level}" title="${key}: ${n} prompts"></i>`);
	}
	return `<div class="heat">${cells.join("")}</div>`;
}

export function renderHtml(s: Stats): string {
	const topModel = s.models[0];
	const topProject = s.projects[0];
	const agentsTotal = s.agents.reduce((a, [, n]) => a + n, 0);
	const peakHour = peak(s.hours);
	const peakDay = peak(s.weekdays);
	const cacheShare = pct(s.tokens.cacheRead, s.tokens.total);
	const record = (label: string, r: Stats["longest"], value: string) =>
		r
			? `<div class="record"><p>${label}</p><strong>${esc(r.name)}</strong><span>${esc(r.project)} · ${value}</span></div>`
			: "";

	const slides = [
		slide(
			"#1db954",
			`pi Wrapped · ${esc(s.label)}`,
			"Your year with pi",
			`<div class="stats">
				<div><b>${num(s.sessions)}</b>sessions</div>
				<div><b>${num(s.prompts)}</b>prompts</div>
				<div><b>${Object.keys(s.days).length}</b>active days</div>
				<div><b>${hours(s.activeMs)}</b>hands-on time</div>
			</div>
			<p class="note">Read from ${num(s.sources.pi)} pi session files${s.sources.claudeCode ? ` and ${num(s.sources.claudeCode)} Claude Code sessions` : ""} on this machine. Nothing was uploaded.</p>`,
		),
		slide(
			"#7c3aed",
			"Your top model",
			topModel ? esc(topModel[0]) : "No models yet",
			`<p class="big">${topModel ? num(topModel[1]) : 0} replies</p>
			${bars(s.models.slice(0, 6))}
			<h3>Providers</h3>${bars(s.providers.slice(0, 5))}`,
		),
		slide(
			"#0ea5e9",
			"Your model of the month",
			"How your taste evolved",
			`<ol class="timeline">${s.modelByMonth
				.map(
					([month, model]) =>
						`<li><span>${month}</span><strong>${esc(model)}</strong></li>`,
				)
				.join("")}</ol>
			<p class="note">${s.modelSwitches} model switches · thinking levels: ${s.thinking.map(([l, n]) => `${esc(l)} ${num(n)}`).join(" · ") || "none recorded"}</p>`,
		),
		slide(
			"#f97316",
			"Your tokens",
			`${num(s.tokens.total)} tokens`,
			`<div class="stats">
				<div><b>${num(s.tokens.output)}</b>written by models</div>
				<div><b>${cacheShare}</b>served from cache</div>
				<div><b>${usd(s.cost)}</b>API-equivalent cost</div>
				<div><b>${s.cacheWarms}</b>cache warms</div>
			</div>
			<p class="note">Cost is what pi and Claude Code record at API list prices. Subscription plans don't bill it, and some providers record $0.</p>`,
		),
		slide(
			"#e11d48",
			"Your top repo",
			topProject ? esc(topProject[0]) : "Nowhere yet",
			bars(s.projects, " prompts"),
		),
		slide(
			"#14b8a6",
			"Your top tools",
			`${num(s.toolCalls)} tool calls`,
			`<div class="cols"><div><h3>Tools</h3>${bars(s.tools.slice(0, 8))}</div>
			<div><h3>Shell commands</h3>${bars(s.bash.slice(0, 8))}</div></div>
			${s.toolFamilies.length ? `<h3>Tool families</h3>${bars(s.toolFamilies.slice(0, 6))}` : ""}
			<p class="note">${pct(s.toolErrors, s.toolCalls)} of tool calls errored.</p>`,
		),
		slide(
			"#a855f7",
			"Your agents",
			`${num(agentsTotal)} subagents spawned`,
			`${bars(s.agents.slice(0, 6))}
			<p class="note">Subagents cost ${usd(s.agentCost)} API-equivalent. ${s.slashCommands.length ? `Commands you sent: ${s.slashCommands.map(([c, n]) => `${esc(c)} ×${n}`).join(", ")}.` : ""}</p>`,
		),
		slide(
			"#eab308",
			"When you pi",
			`${String(peakHour).padStart(2, "0")}:00 on ${WEEKDAYS[peakDay]}s`,
			`${heatmap(s)}
			<div class="stats">
				<div><b>${s.streak.days}</b>day streak${s.streak.days ? `<small>${s.streak.from} → ${s.streak.to}</small>` : ""}</div>
				<div><b>${s.busiestDay ? num(s.busiestDay[1]) : 0}</b>prompts on your busiest day${s.busiestDay ? `<small>${s.busiestDay[0]}</small>` : ""}</div>
			</div>`,
		),
		slide(
			"#3b82f6",
			"Records",
			"Your epic sessions",
			`${record("Longest hands-on", s.longest, s.longest ? hours(s.longest.activeMs) : "")}
			${record("Most prompts", s.chattiest, s.chattiest ? `${s.chattiest.prompts} prompts` : "")}
			${record("Most expensive", s.priciest, s.priciest ? usd(s.priciest.cost) : "")}
			<p class="note">${s.aborted} replies stopped with Esc · ${s.apiErrors} API errors · ${s.compactions} compactions · ${s.branchSummaries} /tree branches · ${s.contextEdits} context edits</p>`,
		),
		slide(
			"#111827",
			"Your pi persona",
			esc(s.persona.title),
			`<p class="big">${esc(s.persona.line)}</p>
			${s.badges.length > 1 ? `<p class="badges">${s.badges.map((b) => `<span>${esc(b)}</span>`).join("")}</p>` : ""}`,
		),
	];

	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>pi Wrapped · ${esc(s.label)}</title>
<style>
*{box-sizing:border-box;margin:0}
html{scroll-snap-type:y mandatory;background:#000}
body{font:16px/1.4 system-ui,-apple-system,sans-serif;color:#fff}
section{min-height:100vh;scroll-snap-align:start;padding:8vh 8vw;background:radial-gradient(circle at 20% 0%,color-mix(in srgb,var(--bg) 85%,#fff),var(--bg) 45%,color-mix(in srgb,var(--bg) 35%,#000));display:flex;flex-direction:column;justify-content:center;gap:1.2rem}
.kicker{text-transform:uppercase;letter-spacing:.15em;font-weight:700;opacity:.8}
h2{font-size:clamp(2.2rem,7vw,5.5rem);line-height:1;font-weight:900;letter-spacing:-.03em;overflow-wrap:anywhere}
h3{margin-top:.6rem;text-transform:uppercase;font-size:.85rem;letter-spacing:.1em;opacity:.8}
.big{font-size:clamp(1.3rem,3vw,2rem);font-weight:700;max-width:40ch}
.note{opacity:.85;max-width:70ch}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(11rem,1fr));gap:1rem}
.stats div{background:#0003;border-radius:1rem;padding:1rem 1.2rem;display:flex;flex-direction:column}
.stats b{font-size:clamp(1.8rem,4vw,3rem);font-weight:900}
.stats small{opacity:.75}
.bars{list-style:none;padding:0;display:grid;gap:.35rem;max-width:56rem}
.bars li{display:grid;grid-template-columns:minmax(6rem,14rem) 1fr auto;align-items:center;gap:.8rem}
.bars .label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
.bars .bar{height:.9rem;border-radius:1rem;background:#fffd;min-width:.3rem}
.bars .n{font-variant-numeric:tabular-nums;font-weight:700}
.cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(20rem,1fr));gap:2rem}
.timeline{list-style:none;padding:0;display:flex;flex-wrap:wrap;gap:.6rem}
.timeline li{background:#0003;border-radius:.8rem;padding:.6rem .9rem;display:flex;flex-direction:column}
.timeline span{opacity:.75;font-size:.85rem}
.heat{display:grid;grid-template-rows:repeat(7,1fr);grid-auto-flow:column;grid-auto-columns:16px;gap:4px;overflow-x:auto;padding-bottom:.4rem}
.heat i{aspect-ratio:1;border-radius:3px;background:#0002}
.heat i.pad{background:none}
.heat .l1{background:#fff5}.heat .l2{background:#fff8}.heat .l3{background:#fffb}.heat .l4{background:#fff}
.record{background:#0003;border-radius:1rem;padding:1rem 1.2rem;max-width:56rem}
.record p{text-transform:uppercase;font-size:.8rem;letter-spacing:.1em;opacity:.75}
.record strong{display:block;font-size:1.3rem}
.record span{opacity:.8}
.badges{display:flex;flex-wrap:wrap;gap:.5rem}
.badges span{border:2px solid #fff;border-radius:2rem;padding:.3rem .9rem;font-weight:700}
</style></head><body>
${slides.join("\n")}
</body></html>`;
}

export function renderSummary(s: Stats, file: string): string {
	const top = (c: Counts, n = 3) =>
		c
			.slice(0, n)
			.map(([k, v]) => `${k} (${num(v)})`)
			.join(", ") || "none";
	return [
		`# pi Wrapped · ${s.label}`,
		"",
		`**${s.persona.title}**: ${s.persona.line}`,
		"",
		`- ${num(s.sessions)} sessions, ${num(s.prompts)} prompts, ${Object.keys(s.days).length} active days, ${hours(s.activeMs)} hands-on`,
		`- Top models: ${top(s.models)}`,
		`- Providers: ${top(s.providers)}`,
		`- Top repos: ${top(s.projects)}`,
		`- ${num(s.toolCalls)} tool calls. Top: ${top(s.tools)}`,
		`- ${num(s.tokens.total)} tokens, ${usd(s.cost)} API-equivalent`,
		`- ${num(s.agents.reduce((a, [, n]) => a + n, 0))} subagents spawned`,
		"",
		`Full report: [${file}](${encodeURI(`file://${file}`)})`,
	].join("\n");
}
