import assert from "node:assert/strict";
import { test } from "node:test";
import { isExtensionSubprocess } from "./extension-subprocess.ts";

test("any spawner's *_CHILD=true marks an extension subprocess", () => {
	// The markers are set by the spawners themselves (AUDIT_LENS_CHILD,
	// COMMENTS_SCRUB_CHILD, SCOUT_CHILD, PR_CHILD).
	assert.equal(isExtensionSubprocess({ COMMENTS_SCRUB_CHILD: "true" }), true);
	assert.equal(isExtensionSubprocess({ PR_CHILD: "true" }), true);
	assert.equal(isExtensionSubprocess({}), false);
	assert.equal(isExtensionSubprocess({ SCOUT_CHILD: "" }), false);
	assert.equal(isExtensionSubprocess({ MY_CHILD_VAR: "true" }), false);
});
