/**
 * True inside a pi spawned by an extension (audit, pr, scout, ...). Each
 * spawner sets its own `*_CHILD=true` in the child env, so the suffix is the
 * shared signal rather than a list that has to be updated every time one is
 * added.
 */
export function isExtensionSubprocess(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return Object.entries(env).some(
		([key, value]) => key.endsWith("_CHILD") && value === "true",
	);
}
