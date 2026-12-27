import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const duckDuckGoModuleUrl = new URL("../duckduckgo.ts", import.meta.url).href;
const searchModuleUrl = new URL("../gemini-search.ts", import.meta.url).href;

const ddgTsStub = `
	export async function searchBrowser(query, options) {
		return globalThis.ddgBrowserSearch(query, options);
	}
	export async function search() {
		throw new Error("Unexpected HTML endpoint search");
	}
`;

function runChild(script, env = {}) {
	const childEnv = { ...process.env };
	for (const key of ["PI_CODING_AGENT_DIR", "TAVILY_API_KEY"]) delete childEnv[key];
	Object.assign(childEnv, env);
	return spawnSync(process.execPath, ["--input-type=module"], {
		input: `
			import { registerHooks } from "node:module";
			registerHooks({
				resolve(specifier, context, nextResolve) {
					if (specifier === "ddg-ts") return { url: "test:ddg-ts", shortCircuit: true };
					return nextResolve(specifier, context);
				},
				load(url, context, nextLoad) {
					if (url === "test:ddg-ts") return { format: "module", source: ${JSON.stringify(ddgTsStub)}, shortCircuit: true };
					return nextLoad(url, context);
				},
			});
			globalThis.ddgBrowserSearch = async () => { throw new Error("Unexpected browser search"); };
			${script}
		`,
		encoding: "utf8",
		env: childEnv,
		maxBuffer: 2 * 1024 * 1024,
	});
}

async function createConfig(config) {
	const home = await mkdtemp(join(tmpdir(), "pi-web-access-duckduckgo-"));
	await writeFile(join(home, "web-search.json"), `${JSON.stringify(config)}\n`, "utf8");
	return home;
}

const RESULTS = [
	{ title: "Bad", url: "javascript:alert(1)", abstract: "Bad snippet" },
	{ title: "Example Docs", url: "//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.com%2Fa", abstract: "First snippet" },
	{ title: "Example Net", url: "https://example.net/b", abstract: "Second snippet" },
	{ title: "Over Limit", url: "https://example.com/c", abstract: "Third snippet" },
];

test("DuckDuckGo uses ddg-ts browser search, decodes redirects, and caps results", () => {
	const child = runChild(`
		let capturedQuery = "";
		globalThis.ddgBrowserSearch = async (query) => {
			capturedQuery = query;
			return ${JSON.stringify(RESULTS)};
		};
		const { searchWithDuckDuckGo, isDuckDuckGoAvailable } = await import(${JSON.stringify(duckDuckGoModuleUrl)});
		const result = await searchWithDuckDuckGo("example search", { numResults: 2 });
		console.log(JSON.stringify({ capturedQuery, available: isDuckDuckGoAvailable(), result }));
	`);
	assert.equal(child.status, 0, child.stderr);
	const output = JSON.parse(child.stdout.trim());
	assert.equal(output.capturedQuery, "example search");
	assert.equal(output.available, true);
	assert.deepEqual(output.result.results, [
		{ title: "Example Docs", url: "https://docs.example.com/a", snippet: "First snippet" },
		{ title: "Example Net", url: "https://example.net/b", snippet: "Second snippet" },
	]);
});

test("DuckDuckGo enforces local domain filters and accepts filtered empty results", () => {
	const child = runChild(`
		globalThis.ddgBrowserSearch = async () => ${JSON.stringify(RESULTS.slice(0, 3))};
		const { searchWithDuckDuckGo, resetDuckDuckGoRateLimit } = await import(${JSON.stringify(duckDuckGoModuleUrl)});
		resetDuckDuckGoRateLimit({ minIntervalMs: 0, cooldownMs: 0 });
		const allowed = await searchWithDuckDuckGo("example", { domainFilter: ["example.net"], numResults: 3 });
		const filtered = await searchWithDuckDuckGo("example", { domainFilter: ["example.com", "-docs.example.com"] });
		console.log(JSON.stringify({ allowed, filtered }));
	`);
	assert.equal(child.status, 0, child.stderr);
	const output = JSON.parse(child.stdout.trim());
	assert.deepEqual(output.allowed.results, [{ title: "Example Net", url: "https://example.net/b", snippet: "Second snippet" }]);
	assert.deepEqual(output.filtered.results, []);
});

test("DuckDuckGo invalid results fail directly and fall through configured invalid-response routing", async () => {
	const home = await createConfig({
		searchRouting: { providers: ["duckduckgo", "tavily"], fallbackOn: ["invalid-response"] },
	});
	const child = runChild(`
		const calls = [];
		globalThis.ddgBrowserSearch = async () => {
			calls.push("ddg-ts");
			return [{ title: "Bad", url: "javascript:alert(1)", abstract: "Bad snippet" }];
		};
		globalThis.fetch = async (url) => {
			calls.push(String(url));
			if (String(url) === "https://api.tavily.com/search") return new Response(JSON.stringify({ answer: "fallback", results: [] }), { status: 200 });
			throw new Error("Unexpected fetch " + url);
		};
		const { searchWithDuckDuckGo, resetDuckDuckGoRateLimit } = await import(${JSON.stringify(duckDuckGoModuleUrl)});
		resetDuckDuckGoRateLimit({ minIntervalMs: 0, cooldownMs: 0 });
		const { search } = await import(${JSON.stringify(searchModuleUrl)});
		let directError = "";
		try { await searchWithDuckDuckGo("blocked"); } catch (error) { directError = String(error); }
		const routed = await search("blocked", { provider: "auto" });
		console.log(JSON.stringify({ directError, routed, calls }));
	`, { PI_CODING_AGENT_DIR: home, TAVILY_API_KEY: "tavily-test-key" });
	assert.equal(child.status, 0, child.stderr);
	const output = JSON.parse(child.stdout.trim());
	assert.match(output.directError, /DuckDuckGo returned no parseable results/);
	assert.equal(output.routed.provider, "tavily");
	assert.deepEqual(output.calls, ["ddg-ts", "ddg-ts", "https://api.tavily.com/search"]);
});

test("DuckDuckGo 503 falls through configured transient routing", async () => {
	const home = await createConfig({
		searchRouting: { providers: ["duckduckgo", "tavily"], fallbackOn: ["transient"] },
	});
	const child = runChild(`
		globalThis.ddgBrowserSearch = async () => { throw new Error("DuckDuckGo browser request failed: 503 Service Unavailable"); };
		globalThis.fetch = async (url) => {
			if (String(url) === "https://api.tavily.com/search") return new Response(JSON.stringify({ answer: "fallback", results: [] }), { status: 200 });
			throw new Error("Unexpected fetch " + url);
		};
		const { search } = await import(${JSON.stringify(searchModuleUrl)});
		console.log(JSON.stringify(await search("unavailable", { provider: "auto" })));
	`, { PI_CODING_AGENT_DIR: home, TAVILY_API_KEY: "tavily-test-key" });
	assert.equal(child.status, 0, child.stderr);
	assert.equal(JSON.parse(child.stdout.trim()).provider, "tavily");
});

test("DuckDuckGo reports browser bot checks distinctly and returns no-results pages as empty", async () => {
	const home = await createConfig({
		searchRouting: { providers: ["duckduckgo", "tavily"], fallbackOn: ["quota"] },
	});
	const child = runChild(`
		globalThis.ddgBrowserSearch = async (query) => {
			if (query === "status202") throw new Error("DuckDuckGo returned an anomaly challenge (HTTP 202); try again later or use a proxy");
			return [];
		};
		globalThis.fetch = async (url) => {
			if (String(url) === "https://api.tavily.com/search") return new Response(JSON.stringify({ answer: "fallback", results: [] }), { status: 200 });
			throw new Error("Unexpected fetch " + url);
		};
		const { searchWithDuckDuckGo, resetDuckDuckGoRateLimit } = await import(${JSON.stringify(duckDuckGoModuleUrl)});
		resetDuckDuckGoRateLimit({ minIntervalMs: 0, cooldownMs: 0 });
		const { search } = await import(${JSON.stringify(searchModuleUrl)});
		let directError = "";
		try { await searchWithDuckDuckGo("status202"); } catch (error) { directError = String(error); }
		const empty = await searchWithDuckDuckGo("empty");
		const routed = await search("status202", { provider: "auto" });
		console.log(JSON.stringify({ directError, empty, routed: routed.provider }));
	`, { PI_CODING_AGENT_DIR: home, TAVILY_API_KEY: "tavily-test-key" });
	assert.equal(child.status, 0, child.stderr);
	const output = JSON.parse(child.stdout.trim());
	assert.match(output.directError, /DuckDuckGo blocked the request with a bot check \(HTTP 202/);
	assert.deepEqual(output.empty, { answer: "", results: [] });
	assert.equal(output.routed, "tavily");
});

test("DuckDuckGo skips the browser after a bot check so routing falls through at once", async () => {
	const home = await createConfig({
		searchRouting: { providers: ["duckduckgo", "tavily"], fallbackOn: ["quota"] },
	});
	const child = runChild(`
		let browserCalls = 0;
		globalThis.ddgBrowserSearch = async () => {
			browserCalls++;
			throw new Error("DuckDuckGo returned an anomaly challenge (HTTP 202); try again later or use a proxy");
		};
		globalThis.fetch = async (url) => {
			if (String(url) === "https://api.tavily.com/search") return new Response(JSON.stringify({ answer: "fallback", results: [] }), { status: 200 });
			throw new Error("Unexpected fetch " + url);
		};
		const { searchWithDuckDuckGo } = await import(${JSON.stringify(duckDuckGoModuleUrl)});
		const { search } = await import(${JSON.stringify(searchModuleUrl)});
		await searchWithDuckDuckGo("first").catch(() => {});
		let second = "";
		try { await searchWithDuckDuckGo("second"); } catch (error) { second = String(error); }
		const routed = await search("third", { provider: "auto" });
		console.log(JSON.stringify({ second, routed: routed.provider, browserCalls }));
	`, { PI_CODING_AGENT_DIR: home, TAVILY_API_KEY: "tavily-test-key" });
	assert.equal(child.status, 0, child.stderr);
	const output = JSON.parse(child.stdout.trim());
	assert.match(output.second, /not retrying for 30m .*rate limited/);
	assert.equal(output.routed, "tavily");
	assert.equal(output.browserCalls, 1);
	const shared = JSON.parse(await readFile(join(home, "duckduckgo-cooldown.json"), "utf8"));
	assert.ok(shared.blockedUntil > Date.now(), "the pause is written for other Pi processes");
});

test("DuckDuckGo timeout falls through configured network routing instead of counting as an abort", async () => {
	const home = await createConfig({
		searchRouting: { providers: ["duckduckgo", "tavily"], fallbackOn: ["network"] },
	});
	const child = runChild(`
		globalThis.ddgBrowserSearch = async () => new Promise(() => {});
		globalThis.fetch = async (url) => {
			if (String(url) === "https://api.tavily.com/search") return new Response(JSON.stringify({ answer: "fallback", results: [] }), { status: 200 });
			throw new Error("Unexpected fetch " + url);
		};
		const { resetDuckDuckGoRateLimit } = await import(${JSON.stringify(duckDuckGoModuleUrl)});
		resetDuckDuckGoRateLimit({ minIntervalMs: 0, timeoutMs: 50 });
		const { search } = await import(${JSON.stringify(searchModuleUrl)});
		const keepAlive = setTimeout(() => {}, 5000); // AbortSignal.timeout alone does not keep Node running
		const routed = await search("slow", { provider: "auto" });
		console.log(JSON.stringify({ routed: routed.provider }));
		clearTimeout(keepAlive);
	`, { PI_CODING_AGENT_DIR: home, TAVILY_API_KEY: "tavily-test-key" });
	assert.equal(child.status, 0, child.stderr);
	assert.equal(JSON.parse(child.stdout.trim()).routed, "tavily");
});
