export const opEnv = (env) =>
	Object.fromEntries(
		Object.entries(env).filter(
			([k, v]) => k.startsWith("OP_") && typeof v === "string",
		),
	);
