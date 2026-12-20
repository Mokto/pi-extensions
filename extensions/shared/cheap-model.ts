export const CHEAP_MODEL_IDS = ["claude-haiku-4-5", "composer-2.5"];
export const SCOUT_MODEL_IDS = ["claude-sonnet-4-6", "composer-2.5"];

type Model = { provider: string; id: string };
type Registry = {
	find(provider: string, id: string): Model | undefined;
	hasConfiguredAuth(model: Model): boolean;
};

/**
 * First of `ids` on the session model's provider, so the task text and tool output
 * never leave the provider the user chose. Falls back to the session model.
 */
export function modelFor(
	model: Model,
	registry: Registry,
	ids: string[],
): Model {
	for (const id of ids) {
		const m = registry.find(model.provider, id);
		if (m && registry.hasConfiguredAuth(m)) return m;
	}
	return model;
}
