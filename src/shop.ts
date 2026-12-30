// Food and grocery search near home, read-only: Swiggy and Zomato dishes, Instamart, Zepto and Blinkit items.
// Swiggy, Zomato and Instamart are read through a Chrome (their MCP servers refuse self-hosted clients or lose the login).
// Zepto comes from an MCP endpoint (`config.food.url`).
// Blinkit has a public search API; it blocks many server addresses, so it goes through `config.proxy`.
import { instamartChrome } from "./instamart-chrome.ts";
import { swiggyChrome } from "./swiggy-chrome.ts";
import { zomatoChrome } from "./zomato-chrome.ts";
import { config, errText, flat, getJson, note } from "./core.ts";

interface Rpc {
  result?: { content?: { text?: string }[]; tools?: { name: string }[] };
  error?: { message?: string };
}

let session: Promise<string | null> | undefined;

async function post(body: object, sid?: string | null): Promise<{ rpc: Rpc | null; sid: string | null }> {
  if (!config.food?.url) throw new Error("Zepto is not set up; set food.url in the config");
  const r = await fetch(config.food.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(sid ? { "mcp-session-id": sid } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`MCP HTTP ${r.status}: ${flat(text, 120)}`);
  // The answer is plain JSON or an event stream; in a stream the last `data:` line is the answer.
  const data = text.split("\n").filter((l) => l.startsWith("data:")).at(-1)?.slice(5) ?? text;
  return { rpc: data.trim() ? (JSON.parse(data) as Rpc) : null, sid: r.headers.get("mcp-session-id") };
}

function open(): Promise<string | null> {
  session ??= (async () => {
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "agent-search", version: "1" } } };
    const { sid } = await post(init);
    await post({ jsonrpc: "2.0", method: "notifications/initialized" }, sid).catch(() => {});
    return sid;
  })();
  return session;
}

/** Call one tool of the food MCP endpoint and return its text. */
export async function mcpCall(tool: string, args: object = {}): Promise<string> {
  const { rpc } = await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args } }, await open());
  if (rpc?.error) throw new Error(rpc.error.message ?? "MCP error");
  return (rpc?.result?.content ?? []).map((c) => c.text ?? "").join("\n");
}

export async function mcpTools(): Promise<string[]> {
  const { rpc } = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, await open());
  return (rpc?.result?.tools ?? []).map((t) => t.name);
}

export interface Row {
  app: string;
  price: number;
  cells: string[];
}

/** Tool-name prefix of the Zepto MCP server. */
const zepto = config.food?.zepto ?? "zepto";

async function zeptoItems(q: string): Promise<Row[]> {
  const tool = `${zepto}-search_products`;
  let text = await mcpCall(tool, { query: q });
  if (text.includes("Store not selected")) {
    const m = /"home" → ID: ([0-9a-f-]+)/i.exec(await mcpCall(`${zepto}-list_saved_addresses`));
    if (!m) throw new Error("no Zepto address with the label home");
    await mcpCall(`${zepto}-select_saved_address`, { addressId: m[1] });
    text = await mcpCall(tool, { query: q });
  }
  const ids = new Map([...text.matchAll(/^\[(\d+)\] pvid: ([0-9a-f-]+), spid: ([0-9a-f-]+)/gm)].map((m) => [m[1]!, `${m[2]}:${m[3]}`]));
  return [...text.matchAll(/^(\d+)\. (.+?) - ₹([\d.]+) \((.+?)\)$/gm)].map((m) => ({ app: "Zepto", price: Number(m[3]), cells: [m[4]!, m[2]!, "in stock", ids.get(m[1]!) ?? ""] }));
}

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
const label = (x: Json | undefined): string => (x && typeof x === "object" && !Array.isArray(x) ? String(x.text ?? "") : String(x ?? ""));

/**
 * One Blinkit search call. `status` uses it too.
 * Blinkit checks the browser text: "Chrome/140" passes, "Chrome/131.0" gets no answer and "Chrome/140.0.0.0" gets 403 (30 Dec 2026).
 */
export function blinkitSearch<T>(q: string): Promise<T> {
  return getJson<T>(`https://blinkit.com/v1/layout/search?q=${encodeURIComponent(q)}&search_type=type_to_search`, {
    headers: {
      app_client: "consumer_web",
      lat: String(config.home?.lat),
      lon: String(config.home?.lon),
      "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140 Safari/537.36",
    },
    body: {},
    timeout: 25,
    proxy: true,
  });
}

async function blinkitItems(q: string): Promise<Row[]> {
  if (!config.home) throw new Error('Blinkit needs the delivery location; set "home" in the config');
  const d = await blinkitSearch<Json>(q);
  const rows = new Map<string, Row>();
  // The layout answer nests product cards at different depths; a card is any object with a name and a price or stock field.
  const walk = (o: Json): void => {
    if (Array.isArray(o)) o.forEach(walk);
    else if (o && typeof o === "object") {
      const name = label(o.name ?? o.display_name);
      if (name && !rows.has(name) && ("normal_price" in o || "inventory" in o || "product_id" in o)) {
        const price = label(o.normal_price ?? o.price);
        rows.set(name, { app: "Blinkit", price: Number(price.replace(/[^\d.]/g, "")) || 0, cells: [label(o.variant), name, o.is_sold_out ? "sold out" : `in stock (${label(o.inventory)})`, ""] });
      }
      Object.values(o).forEach(walk);
    }
  };
  walk(d);
  return [...rows.values()];
}

/** Run every source at the same time. One source that fails must not hide the others. */
async function gather(sources: [string, (q: string) => Promise<Row[]>][], q: string): Promise<{ rows: Row[]; failed: string[] }> {
  const done = await Promise.allSettled(sources.map(([, fn]) => fn(q)));
  const rows: Row[] = [];
  const failed: string[] = [];
  done.forEach((r, i) => {
    const name = sources[i]![0];
    if (r.status === "rejected") {
      failed.push(`${name}: failed (${flat(errText(r.reason), 100)})`);
      note(failed.at(-1)!);
    } else if (!r.value.length) note(`${name}: no results`);
    else rows.push(...r.value);
  });
  // A row with no price (0) goes last.
  return { rows: rows.sort((a, b) => (a.price || Infinity) - (b.price || Infinity)), failed };
}

function table(rows: Row[], widths: number[], failed: string[], foot: string): string {
  if (!rows.length) return failed.length ? `OUTCOME: blocked (${failed.join("; ")})` : "OUTCOME: no-results";
  const lines = rows.map((r) => [r.app.padEnd(9), (r.price ? `₹${r.price}` : "-").padEnd(7), ...r.cells.map((c, i) => (widths[i] ? c.slice(0, widths[i]).padEnd(widths[i]!) : c))].join(" "));
  const apps = [...new Set(rows.map((r) => r.app.toLowerCase()))].join("-and-");
  return [...lines, ...failed, foot, `(via ${apps})`].join("\n");
}

/** `food "dish"`: Swiggy dishes and Zomato restaurants near home, cheapest first. */
export async function food(args: string[]): Promise<string> {
  const { rows, failed } = await gather([["Swiggy", swiggyChrome], ["Zomato", zomatoChrome]], args.join(" "));
  return table(rows, [5, 12, 44, 28, 0], failed, "Menu prices only. Fees, taxes and offers differ: compare the cart total before an order.");
}

/** `shop "item"`: grocery items near home on Instamart, Zepto and Blinkit, cheapest first. */
export async function shop(args: string[]): Promise<string> {
  const { rows, failed } = await gather([["Instamart", instamartChrome], ["Zepto", zeptoItems], ["Blinkit", blinkitItems]], args.join(" "));
  return table(rows, [14, 46, 13, 0], failed, "Shelf prices only. Delivery and handling fees differ by app.");
}
