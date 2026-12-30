import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const extractUrl = new URL("../extract.ts", import.meta.url).href;
const playwrightStub = `
	export const chromium = {
		connectOverCDP(endpoint) { return globalThis.playwrightConnect(endpoint); },
	};
`;

const renderedHtml = `<!doctype html><html><head><title>Rendered page</title></head><body><main><article><h1>Rendered page</h1>${"<p>Browser rendered this substantial article content so the fetch tool can extract it without a hosted reader.</p>".repeat(8)}</article></main></body></html>`;
const dynamicShell = `<!doctype html><html><head><title>Loading</title></head><body><article>Loading...</article><script src="/app.js"></script></body></html>`;

function runScenario({ initialHtml, status = 200 }) {
	const home = mkdtempSync(join(tmpdir(), "pi-web-access-fetch-browser-"));
	writeFileSync(join(home, "web-search.json"), JSON.stringify({ fetchRouting: { providers: ["http"] } }) + "\n");
	const childEnv = { ...process.env, PI_CODING_AGENT_DIR: home, HOME: home, USERPROFILE: home };
	for (const key of ["DDG_BROWSER_DEBUG_URL", "FIRECRAWL_API_KEY", "CRAWL4AI_API_TOKEN", "JINA_API_KEY"]) delete childEnv[key];
	const child = spawnSync(process.execPath, ["--input-type=module"], {
		input: `
			import { registerHooks } from "node:module";
			registerHooks({
				resolve(specifier, context, nextResolve) {
					if (specifier === "playwright") return { url: "test:playwright", shortCircuit: true };
					return nextResolve(specifier, context);
				},
				load(url, context, nextLoad) {
					if (url === "test:playwright") return { format: "module", source: ${JSON.stringify(playwrightStub)}, shortCircuit: true };
					return nextLoad(url, context);
				},
			});
			const calls = [];
			const browserCalls = [];
			let pageClosed = false;
			let browserClosed = false;
			globalThis.fetch = async (url) => {
				calls.push(String(url));
				return new Response(${JSON.stringify(initialHtml)}, { status: ${status}, headers: { "content-type": "text/html" } });
			};
			globalThis.playwrightConnect = async (endpoint) => {
				browserCalls.push(endpoint);
				const page = {
					goto: async () => ({ ok: () => true, status: () => 200, statusText: () => "OK" }),
					waitForLoadState: async () => {},
					content: async () => ${JSON.stringify(renderedHtml)},
					close: async () => { pageClosed = true; },
				};
				return {
					contexts: () => [{ newPage: async () => page }],
					close: async () => { browserClosed = true; },
				};
			};
			const { extractContent } = await import(${JSON.stringify(extractUrl)});
			const result = await extractContent("https://example.com/article", undefined, {
				lookup: async () => [{ address: "93.184.216.34", family: 4 }],
			});
			console.log(JSON.stringify({ calls, browserCalls, pageClosed, browserClosed, result }));
		`,
		encoding: "utf8",
		env: childEnv,
		maxBuffer: 2 * 1024 * 1024,
	});
	assert.equal(child.status, 0, child.stderr);
	return JSON.parse(child.stdout.trim().split("\n").at(-1));
}

test("a JavaScript-only shell is rendered through the existing CDP browser", () => {
	const output = runScenario({ initialHtml: dynamicShell });
	assert.equal(output.result.error, null, output.result.error);
	assert.match(output.result.content, /Browser rendered this substantial article content/);
	assert.deepEqual(output.calls, ["https://example.com/article"]);
	assert.deepEqual(output.browserCalls, ["ws://localhost:9222/devtools/browser"]);
	assert.equal(output.pageClosed, true);
	assert.equal(output.browserClosed, true);
});

test("a complete static page does not connect to the debugging browser", () => {
	const output = runScenario({ initialHtml: renderedHtml });
	assert.equal(output.result.error, null, output.result.error);
	assert.deepEqual(output.calls, ["https://example.com/article"]);
	assert.deepEqual(output.browserCalls, []);
});

test("an HTTP error does not connect to the debugging browser", () => {
	const output = runScenario({ initialHtml: dynamicShell, status: 403 });
	assert.match(output.result.error, /HTTP 403/);
	assert.deepEqual(output.calls, ["https://example.com/article"]);
	assert.deepEqual(output.browserCalls, []);
});
