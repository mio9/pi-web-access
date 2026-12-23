import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const duckDuckGoModuleUrl = new URL("../duckduckgo.ts", import.meta.url).href;
const searchModuleUrl = new URL("../gemini-search.ts", import.meta.url).href;

function runChild(script, env = {}) {
	const childEnv = { ...process.env };
	for (const key of ["PI_CODING_AGENT_DIR", "TAVILY_API_KEY"]) delete childEnv[key];
	Object.assign(childEnv, env);
	return spawnSync(process.execPath, ["--input-type=module"], {
		input: script,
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

const RESULT_HTML = `
<div class="links_main"><div class="result"><h2 class="result__title"><a href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.com%2Fa"> Example Docs </a></h2><div class="result__snippet">First snippet</div></div></div>
<div class="links_main"><div class="result"><h2 class="result__title"><a href="https://example.net/b">Example Net</a></h2><div class="result__snippet">Second snippet</div></div></div>
<div class="links_main"><div class="result"><h2 class="result__title"><a href="javascript:alert(1)">Bad</a></h2><div class="result__snippet">Bad snippet</div></div></div>`;

const INVALID_RESULT_HTML = `
<div class="links_main"><div class="result"><h2 class="result__title"><a href="javascript:alert(1)">Bad</a></h2><div class="result__snippet">Bad snippet</div></div></div>`;

test("DuckDuckGo uses ddg-ts, decodes redirects, and caps results", () => {
	const child = runChild(`
		let capturedUrl = "";
		let capturedMethod = "";
		let capturedBody = "";
		let capturedHeaders = null;
		globalThis.fetch = async (url, init) => {
			capturedUrl = String(url);
			capturedMethod = init.method;
			capturedBody = String(init.body);
			capturedHeaders = init.headers;
			return new Response(${JSON.stringify(RESULT_HTML)}, { status: 200 });
		};
		const { searchWithDuckDuckGo, isDuckDuckGoAvailable } = await import(${JSON.stringify(duckDuckGoModuleUrl)});
		const result = await searchWithDuckDuckGo("example search", { numResults: 1 });
		console.log(JSON.stringify({ capturedUrl, capturedMethod, capturedBody, capturedHeaders, available: isDuckDuckGoAvailable(), result }));
	`);
	assert.equal(child.status, 0, child.stderr);
	const output = JSON.parse(child.stdout.trim());
	const url = new URL(output.capturedUrl);
	assert.equal(url.origin + url.pathname, "https://html.duckduckgo.com/html/");
	assert.equal(output.capturedMethod, "POST");
	assert.equal(new URLSearchParams(output.capturedBody).get("q"), "example search");
	assert.equal(output.capturedHeaders["Content-Type"], "application/x-www-form-urlencoded");
	assert.equal(output.available, true);
	assert.deepEqual(output.result.results, [{ title: "Example Docs", url: "https://docs.example.com/a", snippet: "First snippet" }]);
});

test("DuckDuckGo enforces local domain filters and accepts filtered empty results", () => {
	const child = runChild(`
		globalThis.fetch = async () => new Response(${JSON.stringify(RESULT_HTML)}, { status: 200 });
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
		globalThis.fetch = async (url) => {
			calls.push(String(url));
			if (String(url).startsWith("https://html.duckduckgo.com/html/")) return new Response(${JSON.stringify(INVALID_RESULT_HTML)}, { status: 200 });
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
	assert.deepEqual(output.calls, [
		"https://html.duckduckgo.com/html/",
		"https://html.duckduckgo.com/html/",
		"https://api.tavily.com/search",
	]);
});

test("DuckDuckGo 503 falls through configured transient routing", async () => {
	const home = await createConfig({
		searchRouting: { providers: ["duckduckgo", "tavily"], fallbackOn: ["transient"] },
	});
	const child = runChild(`
		globalThis.fetch = async (url) => {
			if (String(url).startsWith("https://html.duckduckgo.com/html/")) return new Response("unavailable", { status: 503 });
			if (String(url) === "https://api.tavily.com/search") return new Response(JSON.stringify({ answer: "fallback", results: [] }), { status: 200 });
			throw new Error("Unexpected fetch " + url);
		};
		const { search } = await import(${JSON.stringify(searchModuleUrl)});
		console.log(JSON.stringify(await search("unavailable", { provider: "auto" })));
	`, { PI_CODING_AGENT_DIR: home, TAVILY_API_KEY: "tavily-test-key" });
	assert.equal(child.status, 0, child.stderr);
	assert.equal(JSON.parse(child.stdout.trim()).provider, "tavily");
});

test("DuckDuckGo reports HTTP bot checks distinctly and returns no-results pages as empty", async () => {
	const home = await createConfig({
		searchRouting: { providers: ["duckduckgo", "tavily"], fallbackOn: ["quota"] },
	});
	const child = runChild(`
		const pages = {
			status202: [202, '<p>please wait</p>'],
			empty: [200, '<div class="no-results__message">No results found for <b>zzz</b>.</div>'],
		};
		globalThis.fetch = async (url, init) => {
			if (String(url) === "https://api.tavily.com/search") return new Response(JSON.stringify({ answer: "fallback", results: [] }), { status: 200 });
			const query = new URLSearchParams(init.body).get("q");
			const [status, body] = pages[query];
			return new Response(body, { status });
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

test("DuckDuckGo skips the network after a bot check so routing falls through at once", async () => {
	const home = await createConfig({
		searchRouting: { providers: ["duckduckgo", "tavily"], fallbackOn: ["quota"] },
	});
	const child = runChild(`
		const calls = [];
		globalThis.fetch = async (url) => {
			calls.push(new URL(url).host);
			if (String(url) === "https://api.tavily.com/search") return new Response(JSON.stringify({ answer: "fallback", results: [] }), { status: 200 });
			return new Response("<p>please wait</p>", { status: 202 });
		};
		const { searchWithDuckDuckGo } = await import(${JSON.stringify(duckDuckGoModuleUrl)});
		const { search } = await import(${JSON.stringify(searchModuleUrl)});
		await searchWithDuckDuckGo("first").catch(() => {});
		let second = "";
		try { await searchWithDuckDuckGo("second"); } catch (error) { second = String(error); }
		const routed = await search("third", { provider: "auto" });
		console.log(JSON.stringify({ second, routed: routed.provider, calls }));
	`, { PI_CODING_AGENT_DIR: home, TAVILY_API_KEY: "tavily-test-key" });
	assert.equal(child.status, 0, child.stderr);
	const output = JSON.parse(child.stdout.trim());
	assert.match(output.second, /not retrying for 30m .*rate limited/);
	assert.equal(output.routed, "tavily");
	assert.deepEqual(output.calls, ["html.duckduckgo.com", "api.tavily.com"]);
	const shared = JSON.parse(await readFile(join(home, "duckduckgo-cooldown.json"), "utf8"));
	assert.ok(shared.blockedUntil > Date.now(), "the pause is written for other Pi processes");
});

test("DuckDuckGo timeout falls through configured network routing instead of counting as an abort", async () => {
	const home = await createConfig({
		searchRouting: { providers: ["duckduckgo", "tavily"], fallbackOn: ["network"] },
	});
	const child = runChild(`
		globalThis.fetch = async (url, init) => {
			if (String(url) === "https://api.tavily.com/search") return new Response(JSON.stringify({ answer: "fallback", results: [] }), { status: 200 });
			return new Promise(() => {});
		};
		const { resetDuckDuckGoRateLimit } = await import(${JSON.stringify(duckDuckGoModuleUrl)});
		resetDuckDuckGoRateLimit({ minIntervalMs: 0, timeoutMs: 50 });
		const keepAlive = setTimeout(() => {}, 5000); // AbortSignal.timeout alone does not keep Node running
		const { search } = await import(${JSON.stringify(searchModuleUrl)});
		const routed = await search("slow", { provider: "auto" });
		console.log(JSON.stringify({ routed: routed.provider }));
		clearTimeout(keepAlive);
	`, { PI_CODING_AGENT_DIR: home, TAVILY_API_KEY: "tavily-test-key" });
	assert.equal(child.status, 0, child.stderr);
	assert.equal(JSON.parse(child.stdout.trim()).routed, "tavily");
});
