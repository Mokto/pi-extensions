import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";

const AUTH_ERROR_RE =
	/\b(no api key|unauthenticated|unauthorized|unauthorised|forbidden|invalid api key|invalid key|authentication failed|session expired)\b/i;

function banner(
	name: string,
	provider: string,
	reason: "missing" | "failed",
): string {
	if (provider === "cursor") {
		const title =
			reason === "missing"
				? "Cursor needs an API key"
				: "Couldn't sign in to Cursor";
		return `${title}. Your Cursor app login isn't reused. Run /login and choose API key, or set CURSOR_API_KEY.`;
	}
	const title =
		reason === "missing"
			? `${name} isn't signed in`
			: `Couldn't sign in to ${name}`;
	return `${title}. Run /login, or pick another model.`;
}

async function providerNeedsAuth(
	ctx: ExtensionContext,
): Promise<string | undefined> {
	const model = ctx.model;
	if (!model) return undefined;
	const provider = model.provider;
	const status = ctx.modelRegistry.getProviderAuthStatus(provider);
	const key = await ctx.modelRegistry.getApiKeyForProvider(provider);
	if (key) return undefined;
	if (!status.configured) return provider;
	// Stored creds exist but resolution failed (e.g. expired OAuth refresh).
	return provider;
}

function showAuthBanner(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	provider: string,
	reason: "missing" | "failed",
): void {
	const text = banner(
		ctx.modelRegistry.getProviderDisplayName(provider),
		provider,
		reason,
	);
	if (ctx.mode === "tui") {
		pi.sendMessage(
			{ customType: "auth-status", content: text, display: true },
			{ triggerTurn: false },
		);
	}
	ctx.ui.notify(text, "error");
}

export default function authStatus(pi: ExtensionAPI): void {
	const warnedProviders = new Set<string>();

	pi.on("session_start", async (_event, ctx) => {
		const provider = await providerNeedsAuth(ctx);
		if (!provider || warnedProviders.has(provider)) return;
		warnedProviders.add(provider);
		showAuthBanner(pi, ctx, provider, "missing");
	});

	pi.on("model_select", async (_event, ctx) => {
		const provider = await providerNeedsAuth(ctx);
		if (!provider) return;
		if (warnedProviders.has(provider)) return;
		warnedProviders.add(provider);
		showAuthBanner(pi, ctx, provider, "missing");
	});

	pi.on("agent_end", async (event, ctx) => {
		const last = event.messages.at(-1);
		if (last?.role !== "assistant" || last.stopReason !== "error") return;
		const message = last.errorMessage ?? "";
		if (!AUTH_ERROR_RE.test(message)) return;
		// Transient Cursor SDK connect failures also match AUTH_ERROR_RE; skip when a key is configured.
		if (!(await providerNeedsAuth(ctx))) return;
		const provider = ctx.model?.provider ?? "provider";
		showAuthBanner(pi, ctx, provider, "failed");
	});
}
