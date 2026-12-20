import assert from "node:assert/strict";
import { test } from "node:test";
import { isDockerSockDownError } from "./detect.ts";

test("matches OrbStack's socket-missing error", () => {
	assert.equal(
		isDockerSockDownError(
			"failed to connect to the docker API at unix:///var/run/docker.sock: check if the path is correct and if the daemon is running: dial unix /var/run/docker.sock: connect: no such file or directory",
		),
		true,
	);
});

test("matches Docker Desktop's socket-missing phrasing", () => {
	assert.equal(
		isDockerSockDownError(
			"Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
		),
		true,
	);
});

test("does not match a daemon that's up but refusing (different failure mode)", () => {
	assert.equal(
		isDockerSockDownError(
			"dial unix /var/run/docker.sock: connect: connection refused",
		),
		false,
	);
});

test("does not match unrelated bash errors", () => {
	assert.equal(isDockerSockDownError("command not found: foo"), false);
});
