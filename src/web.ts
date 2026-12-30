// Open web: `web` finds pages, `read` gets the text of pages. Tavily and Exa both cost credits,
// so one provider answers and the other one is the backup.
import { config, errText, flat, keyNames, note, opts, paid, pool } from "./core.ts";

export interface Hit {
  url: string;
  title: string;
  text: string;
  /** YYYY-MM-DD, or "" when the provider gives no date. */
  date: string;
}

export interface WebOpts {
  when?: string;
  site?: string;
  max?: number;
}

type WebProvider = "tavily" | "exa";
const SEARCH_TTL = 6 * 3600;
const READ_TTL = 24 * 3600;
const DAYS: Record<string, number> = { day: 1, week: 7, month: 30, year: 365 };
/** Fewer hits than this count as a weak answer: the next provider adds its hits. */
const FEW = 3;

interface TavilySearch {
  results?: { url: string; title?: string; content?: string; published_date?: string }[];
}
interface ExaSearch {
  results?: { url: string; title?: string; highlights?: string[]; text?: string; publishedDate?: string }[];
}

async function search(p: WebProvider, q: string, o: WebOpts): Promise<Hit[]> {
  const max = o.max ?? 8;
  if (p === "tavily") {
    const body = { query: q, max_results: max, include_usage: true, ...(o.when ? { time_range: o.when } : {}), ...(o.site ? { include_domains: [o.site] } : {}) };
    const d = await paid<TavilySearch>("tavily", "https://api.tavily.com/search", { body, ttl: SEARCH_TTL });
    return (d.results ?? []).map((r) => ({ url: r.url, title: r.title ?? "", text: r.content ?? "", date: (r.published_date ?? "").slice(0, 10) }));
  }
  const since = o.when && DAYS[o.when] ? new Date(Date.now() - DAYS[o.when]! * 86400_000).toISOString() : undefined;
  const body = { query: q, numResults: max, type: "auto", contents: { highlights: true }, ...(since ? { startPublishedDate: since } : {}), ...(o.site ? { includeDomains: [o.site] } : {}) };
  const d = await paid<ExaSearch>("exa", "https://api.exa.ai/search", { body, ttl: SEARCH_TTL });
  return (d.results ?? []).map((r) => ({ url: r.url, title: r.title ?? "", text: r.highlights?.[0] ?? r.text ?? "", date: (r.publishedDate ?? "").slice(0, 10) }));
}

const sameLink = (u: string) => u.replace(/^https?:\/\/(www\.)?/, "").replace(/[/#?]+$/, "").toLowerCase();

export function webOrder(): WebProvider[] {
  return (config.web ?? ["tavily", "exa"]).filter((p) => keyNames(p).length > 0);
}

/**
 * Web hits for other commands. The first provider answers. The next one runs only when the first
 * fails or returns fewer than 3 hits, or when `both` is set. Each provider call costs credits.
 */
export async function webHits(q: string, o: WebOpts & { provider?: string; both?: boolean } = {}): Promise<{ hits: Hit[]; via: string[]; errors: string[] }> {
  const order = o.provider ? webOrder().filter((p) => p === o.provider) : webOrder();
  if (!order.length) throw new Error(o.provider ? `${o.provider} is not set up (no key)` : "no web provider is set up; set TAVILY_API_KEY or EXA_API_KEY");
  const hits: Hit[] = [];
  const via: string[] = [];
  const errors: string[] = [];
  const add = (p: WebProvider, found: Hit[]) => {
    const seen = new Set(hits.map((h) => sameLink(h.url)));
    const fresh = found.filter((h) => !seen.has(sameLink(h.url)));
    if (fresh.length) via.push(p);
    hits.push(...fresh);
  };
  if (o.both) {
    const all = await Promise.allSettled(order.map((p) => search(p, q, o)));
    all.forEach((r, i) => (r.status === "fulfilled" ? add(order[i]!, r.value) : errors.push(errText(r.reason))));
    return { hits, via, errors };
  }
  for (const p of order) {
    try {
      add(p, await search(p, q, o));
    } catch (e) {
      errors.push(errText(e));
      note(`${p} failed (${flat(errText(e), 100)})`);
      continue;
    }
    if (hits.length >= FEW) break;
    if (p !== order.at(-1)) note(`${p} returned ${hits.length} result(s); adding the next provider`);
  }
  return { hits, via, errors };
}

export async function web(args: string[]): Promise<string> {
  const { o, pos } = opts(args, ["when", "site", "max", "provider"]);
  const both = pos.includes("--both");
  const q = pos.filter((a) => a !== "--both").join(" ");
  const r = await webHits(q, { when: o.when, site: o.site, max: o.max ? Number(o.max) : undefined, provider: o.provider, both });
  if (!r.hits.length) return r.errors.length ? `OUTCOME: blocked (${flat(r.errors.join("; "), 200)})` : "OUTCOME: no-results";
  const lines = r.hits.map((h) => `${h.date || "no date"} | ${flat(h.title, 100)} | ${flat(h.text, 220)} | ${h.url}`);
  return [...lines, `(via ${r.via.join("-and-")})`].join("\n");
}

interface TavilyExtract {
  results?: { url: string; raw_content?: string }[];
  failed_results?: { url: string; error?: string }[];
}
interface ExaContents {
  results?: { url: string; title?: string; text?: string; publishedDate?: string }[];
  statuses?: { id: string; status: string; error?: { tag?: string; httpStatusCode?: number } }[];
}

/** Page text from the first provider that has it. Exa goes first: it costs less for one page and returns more text. */
export async function pageText(url: string, provider?: string): Promise<{ text: string; title: string; date: string; via: string } | { error: string }> {
  const order = (["exa", "tavily"] as const).filter((p) => keyNames(p).length > 0 && (!provider || p === provider));
  const errors: string[] = [];
  for (const p of order) {
    try {
      if (p === "exa") {
        const d = await paid<ExaContents>("exa", "https://api.exa.ai/contents", { body: { urls: [url], text: true }, ttl: READ_TTL });
        const r = d.results?.[0];
        if (r?.text && r.text.length > 200) return { text: r.text, title: r.title ?? "", date: (r.publishedDate ?? "").slice(0, 10), via: "exa" };
        const s = d.statuses?.[0]?.error;
        errors.push(`exa: ${s ? `${s.tag} ${s.httpStatusCode ?? ""}`.trim() : "no text"}`);
      } else {
        const d = await paid<TavilyExtract>("tavily", "https://api.tavily.com/extract", { body: { urls: [url], extract_depth: "advanced", include_usage: true }, ttl: READ_TTL });
        const text = d.results?.[0]?.raw_content ?? "";
        if (text.length > 200) return { text, title: "", date: "", via: "tavily" };
        errors.push(`tavily: ${d.failed_results?.[0]?.error ?? "no text"}`);
      }
    } catch (e) {
      errors.push(`${p}: ${flat(errText(e), 100)}`);
    }
  }
  return { error: errors.join("; ") || "no page reader is set up; set EXA_API_KEY or TAVILY_API_KEY" };
}

/** `read URL...`: sites with their own reader go there (free or cheaper, and with comments); other pages go to Exa, then Tavily. */
export async function read(args: string[]): Promise<string> {
  const { o, pos } = opts(args, ["max", "provider"]);
  const max = Number(o.max ?? 20000);
  const social = await import("./social.ts");
  const one = async (u: string): Promise<string> => {
    if (/reddit\.com\/.*comments\//.test(u)) return social.thread([u]);
    if (/(youtube\.com|youtu\.be)\//.test(u)) return `## ${u}\n${await social.transcript([u])}`;
    if (/(x|twitter)\.com\/[^/]+\/status\//.test(u)) return social.tweet([u]);
    if (/news\.ycombinator\.com\/item/.test(u)) return social.hnthread([u]);
    const r = await pageText(u, o.provider);
    if ("error" in r) return `## ${u}\nOUTCOME: blocked (${flat(r.error, 200)})`;
    const cut = r.text.length > max ? `\n[cut at ${max} of ${r.text.length} characters; use --max N for more]` : "";
    return `## ${r.title || u}\n${r.date ? `${r.date} | ` : ""}${u}\n\n${r.text.slice(0, max)}${cut}\n(via ${r.via})`;
  };
  return (await pool(pos, 4, one)).join("\n\n");
}
