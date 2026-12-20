import assert from "node:assert/strict";
import {
	mkdir,
	mkdtemp,
	rm,
	symlink,
	truncate,
	writeFile,
} from "node:fs/promises";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createHtmlPreview } from "./preview.ts";

test("serves only registered HTML snapshots over loopback until shutdown", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "html-preview-test-"));
	const preview = createHtmlPreview();
	t.after(() => rm(dir, { recursive: true, force: true }));
	t.after(() => preview.close());
	const path = join(dir, "report.html");
	const second = join(dir, "second.htm");
	const report = "<title>Local report</title>";
	await writeFile(path, report);
	await writeFile(second, "Another report");
	const [url, another] = (
		await Promise.all([preview.publish(path), preview.publish(second)])
	).map((link) => new URL(link));
	assert.equal(url.hostname, "127.0.0.1");
	assert.equal(url.origin, another.origin);
	assert.notEqual(url.pathname, another.pathname);
	await writeFile(path, "Changed");

	const response = await fetch(url);
	assert.equal(response.status, 200);
	assert.equal(
		response.headers.get("content-type"),
		"text/html; charset=utf-8",
	);
	assert.equal(response.headers.get("cache-control"), "no-store");
	assert.match(
		response.headers.get("content-security-policy") ?? "",
		/sandbox allow-scripts; default-src 'none'/,
	);
	assert.equal(await response.text(), report);
	assert.equal(await (await fetch(another)).text(), "Another report");
	assert.equal(
		(await fetch(url, { method: "HEAD" })).headers.get("content-length"),
		String(report.length),
	);
	assert.equal((await fetch(url, { method: "POST" })).status, 404);
	assert.equal((await fetch(url.origin)).status, 404);
	assert.equal((await fetch(new URL("../second.htm", url))).status, 404);
	const wrongHost = await new Promise<number | undefined>((resolve, reject) => {
		get(url, { headers: { Host: "not-loopback.test" } }, (res) => {
			res.resume();
			resolve(res.statusCode);
		}).on("error", reject);
	});
	assert.equal(wrongHost, 404);

	for (let i = 0; i < 18; i++) await preview.publish(path);
	await assert.rejects(
		preview.publish(path),
		/limit 20.*Calling again won't help/,
	);
	assert.equal(await (await fetch(url)).text(), report);

	preview.close();
	await assert.rejects(fetch(url), TypeError);
	await assert.rejects(preview.publish(path), { name: "AbortError" });
});

test("rejects cancelled, non-HTML, non-regular, linked, and oversized inputs", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "html-preview-test-"));
	const preview = createHtmlPreview();
	t.after(() => rm(dir, { recursive: true, force: true }));
	t.after(() => preview.close());
	const path = join(dir, "report.html");
	await writeFile(path, "");
	await assert.rejects(preview.publish(path, AbortSignal.abort()), {
		name: "AbortError",
	});
	const text = join(dir, "private.txt");
	await writeFile(text, "not HTML");
	await assert.rejects(preview.publish(text), /Use an .html or .htm file/);
	const directory = join(dir, "directory.html");
	await mkdir(directory);
	await assert.rejects(preview.publish(directory), /regular HTML file/);
	const alias = join(dir, "alias.html");
	await symlink(text, alias);
	await assert.rejects(preview.publish(alias), { code: "ELOOP" });
	await truncate(path, 5 * 1024 * 1024 + 1);
	await assert.rejects(preview.publish(path), /5 MiB/);
});
