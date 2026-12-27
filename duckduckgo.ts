import { searchBrowser } from "ddg-ts";
import { activityMonitor } from "./activity.ts";
import { awaitWithAbort } from "./abortable.ts";
import { normalizeDomain } from "./domain-filter-normalization.ts";
import { join } from "node:path";
import { DuckDuckGoBotCheckError, DuckDuckGoRateLimit, type DuckDuckGoRateLimitOptions } from "./duckduckgo-rate-limit.ts";
import type { SearchOptions, SearchResult, SearchResponse } from "./perplexity.ts";
import { normalizeSearchResultCount } from "./search-result-count-normalization.ts";
import { getWebSearchConfigDir } from "./utils.ts";

const SEARCH_URL = "https://duckduckgo.com/";
/** Bot-check pause, shared by every Pi process using this config directory. */
const STATE_FILE = "duckduckgo-cooldown.json";
let rateLimit: DuckDuckGoRateLimit | null = null;

function getRateLimit(): DuckDuckGoRateLimit {
	return rateLimit ??= new DuckDuckGoRateLimit({ statePath: join(getWebSearchConfigDir(), STATE_FILE) });
}

/** Replace the request spacing and bot-check cooldown state (for tests); without `statePath` nothing is shared. */
export function resetDuckDuckGoRateLimit(options?: DuckDuckGoRateLimitOptions): void {
	rateLimit = new DuckDuckGoRateLimit(options);
}

interface NormalizedDomainFilters {
	allowed: string[];
	blocked: string[];
}

function normalizeDomainFilters(domainFilter: string[] | undefined): NormalizedDomainFilters {
	const filters: NormalizedDomainFilters = { allowed: [], blocked: [] };
	for (const raw of domainFilter ?? []) {
		const domain = normalizeDomain(raw);
		if (!domain) continue;
		const target = raw.trim().startsWith("-") ? filters.blocked : filters.allowed;
		if (!target.includes(domain)) target.push(domain);
	}
	return filters;
}

function hostMatchesDomain(hostname: string, domain: string): boolean {
	return hostname === domain || hostname.endsWith(`.${domain}`);
}

function matchesDomainFilters(url: string, filters: NormalizedDomainFilters): boolean {
	if (filters.allowed.length === 0 && filters.blocked.length === 0) return true;
	const hostname = new URL(url).hostname.toLowerCase();
	if (filters.allowed.length > 0 && !filters.allowed.some(domain => hostMatchesDomain(hostname, domain))) return false;
	return !filters.blocked.some(domain => hostMatchesDomain(hostname, domain));
}

function decodeResultUrl(href: string): string | null {
	try {
		const link = new URL(href, SEARCH_URL);
		const destination = link.searchParams.get("uddg") ?? link.href;
		const url = new URL(destination);
		return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
	} catch {
		return null;
	}
}

export function isDuckDuckGoAvailable(): boolean {
	return true;
}

export async function searchWithDuckDuckGo(query: string, options: SearchOptions = {}): Promise<SearchResponse> {
	const activityId = activityMonitor.logStart({ type: "api", query });

	try {
		return await getRateLimit().run(async signal => {
			const found = await awaitWithAbort(searchBrowser(query), signal).catch((err: unknown) => {
				const message = err instanceof Error ? err.message : String(err);
				if (message.includes("anomaly challenge")) throw new DuckDuckGoBotCheckError(202);
				const status = message.match(/request failed:\s*(\d{3})\b/i)?.[1];
				if (status) throw new Error(`DuckDuckGo search error ${status}: ${message}`);
				throw err;
			});
			const filters = normalizeDomainFilters(options.domainFilter);
			const results: SearchResult[] = [];
			let parseableResults = 0;
			for (const result of found) {
				const title = result.title.trim();
				const resultUrl = result.url ? decodeResultUrl(result.url) : null;
				if (!title || !resultUrl) continue;
				parseableResults++;
				if (!matchesDomainFilters(resultUrl, filters)) continue;
				const snippet = result.abstract.trim();
				results.push({ title, url: resultUrl, snippet });
				if (results.length >= normalizeSearchResultCount(options.numResults)) break;
			}
			// ddg-ts returns [] for both no-results and an unrecognized rendered page, so those cases cannot be distinguished here.
			if (parseableResults === 0 && found.length > 0) {
				throw new Error("DuckDuckGo returned no parseable results (invalid response)");
			}

			activityMonitor.logComplete(activityId, 200);
			const answer = results.map(result => result.snippet
				? `${result.snippet}\nSource: ${result.title} (${result.url})`
				: `Source: ${result.title} (${result.url})`).join("\n\n");
			return { answer, results };
		}, options.signal);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (message.toLowerCase().includes("abort")) activityMonitor.logComplete(activityId, 0);
		else activityMonitor.logError(activityId, message);
		throw err;
	}
}
