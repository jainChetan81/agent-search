// Food and grocery search near home, read-only: Swiggy and Zomato dishes, Instamart, Zepto and Blinkit items.
// The Swiggy, Instamart, Zomato and Zepto tools come from one MCP endpoint (`config.food.url`).
// Blinkit has a public search API; it blocks many server addresses, so it goes through `config.proxy`.
import { chromeReady, withTab } from "./chrome.ts";
import { config, errText, flat, getJson, note } from "./core.ts";

interface Rpc {
  result?: { content?: { text?: string }[]; tools?: { name: string }[] };
  error?: { message?: string };
}

let session: Promise<string | null> | undefined;

async function post(body: object, sid?: string | null): Promise<{ rpc: Rpc | null; sid: string | null }> {
  if (!config.food) throw new Error('food apps are not set up; set "food" in the config');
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

const app = (name: "swiggy" | "instamart" | "zomato" | "zepto") =>
  config.food?.[name] ?? { swiggy: "swiggy-food", instamart: "swiggy-instamart", zomato: "zomato", zepto: "zepto" }[name];

/** The Swiggy address with the label Home. Swiggy Food and Instamart keep separate address lists. */
async function swiggyHome(server: string): Promise<string> {
  const m = /\[Home\].*?\(ID: ([^)]+)\)/.exec(await mcpCall(`${server}-get_addresses`));
  if (!m) throw new Error("no Swiggy address with the label Home");
  return m[1]!;
}

export interface Row {
  app: string;
  price: number;
  cells: string[];
}

async function swiggyDishes(q: string): Promise<Row[]> {
  const text = await mcpCall(`${app("swiggy")}-search_menu`, { addressId: await swiggyHome(app("swiggy")), query: q });
  const re = /^\d+\. (.+?) - ₹([\d.]+) \| (?:Non-Veg|Veg|Egg)(?: \| ([\d.]+)★)? \| (.+?) \(restaurantId: (\d+)\) \(ID: (\d+)\)/gm;
  return [...text.matchAll(re)].map((m) => ({ app: "Swiggy", price: Number(m[2]), cells: [`${m[3] ?? "-"}★`, "", m[1]!, m[4]!, `res ${m[5]} item ${m[6]}`] }));
}

interface ZomatoSearch {
  results?: { name: string; res_id: number; rating?: number; eta?: string; items?: { name: string; price?: number; variant_id?: string }[] }[];
}
interface ZomatoAddresses {
  addresses?: { label?: string; address_id: string }[];
}

async function zomatoDishes(q: string): Promise<Row[]> {
  const list = JSON.parse(await mcpCall(`${app("zomato")}-get_saved_addresses_for_user`)) as ZomatoAddresses;
  const home = list.addresses?.find((a) => a.label === "Home");
  if (!home) throw new Error("no Zomato address with the label Home");
  const d = JSON.parse(await mcpCall(`${app("zomato")}-get_restaurants_for_keyword`, { address_id: home.address_id, keyword: q })) as ZomatoSearch;
  return (d.results ?? []).flatMap((r) =>
    (r.items ?? []).map((i) => ({ app: "Zomato", price: Number(i.price ?? 0), cells: [`${r.rating ?? "-"}★`, r.eta ?? "", i.name, r.name, `res ${r.res_id} variant ${i.variant_id}`] })),
  );
}

interface Instamart {
  products?: { variations?: { displayName?: string; quantityDescription?: string; isInStockAndAvailable?: boolean; spinId?: string; skuId?: string; price?: { offerPrice?: number } }[] }[];
}

async function instamartMcp(q: string): Promise<Row[]> {
  const text = await mcpCall(`${app("instamart")}-search_products`, { addressId: await swiggyHome(app("instamart")), query: q });
  // The tool puts a text line before the JSON object.
  const at = text.indexOf('{\n  "query"');
  const d = JSON.parse(text.slice(at >= 0 ? at : text.indexOf("{"))) as Instamart;
  return (d.products ?? []).flatMap((p) =>
    (p.variations ?? []).map((v) => ({
      app: "Instamart",
      price: Number(v.price?.offerPrice ?? 0),
      cells: [v.quantityDescription ?? "", v.displayName ?? "", v.isInStockAndAvailable ? "in stock" : "sold out", `${v.spinId}:${v.skuId}`],
    })),
  );
}

/**
 * Instamart through its own web API, called inside a logged-in Chrome. It needs no rendered page, so a background tab works.
 * Prices and stock are for the address saved in that Chrome, which can differ from the MCP address.
 */
async function instamartChrome(q: string): Promise<Row[]> {
  const body = { facets: [], sortAttribute: "", query: q, search_results_offset: "0", page_type: "INSTAMART_SEARCH_PAGE", is_pre_search_tag: false };
  const text = await withTab(
    "https://instamart.in/",
    async (js) => {
      for (let i = 0; i < 30 && (await js("location.hostname.endsWith('instamart.in') && document.readyState")) !== "complete"; i++) await Bun.sleep(300);
      return js(`(async () => {
        const r = await fetch('/api/instamart/search/v2?offset=0&ageConsent=false&voiceSearchTrackingId=&storeId=&primaryStoreId=&secondaryStoreId=',
          { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(body))} });
        return r.ok ? await r.text() : 'HTTP ' + r.status;
      })()`);
    },
    40,
  );
  if (typeof text !== "string" || text.startsWith("HTTP ")) throw new Error(`instamart.in answered ${flat(text, 40)}`);
  const rows = new Map<string, Row>();
  // Product cards sit at different depths; a card is any object with a name and a list of variations.
  const walk = (o: Json): void => {
    if (Array.isArray(o)) o.forEach(walk);
    else if (o && typeof o === "object") {
      if (Array.isArray(o.variations) && o.displayName) {
        for (const v of o.variations as InstamartWebVariation[]) {
          const id = `${v.spinId}:${v.skuId}`;
          const price = Number(v.price?.offerPrice?.units ?? 0) + (v.price?.offerPrice?.nanos ?? 0) / 1e9;
          if (!rows.has(id)) rows.set(id, { app: "Instamart", price, cells: [v.quantityDescription ?? "", v.displayName ?? "", v.inventory?.inStock ? "in stock" : "sold out", id] });
        }
      } else Object.values(o).forEach(walk);
    }
  };
  walk(JSON.parse(text) as Json);
  return [...rows.values()];
}

interface InstamartWebVariation {
  spinId?: string;
  skuId?: string;
  quantityDescription?: string;
  displayName?: string;
  inventory?: { inStock?: boolean };
  price?: { offerPrice?: { units?: string; nanos?: number } };
}

/** Instamart: the MCP tools first, then the web API in Chrome. Swiggy closed its MCP to self-hosted clients on 24 Dec 2026 (swiggy-mcp-server-manifest issue 172). */
async function instamartItems(q: string): Promise<Row[]> {
  try {
    return await instamartMcp(q);
  } catch (e) {
    if (!chromeReady()) throw e;
    note(`Instamart MCP failed (${flat(errText(e), 80)}); using instamart.in in Chrome`);
    return instamartChrome(q);
  }
}

async function zeptoItems(q: string): Promise<Row[]> {
  const tool = `${app("zepto")}-search_products`;
  let text = await mcpCall(tool, { query: q });
  if (text.includes("Store not selected")) {
    const m = /"home" → ID: ([0-9a-f-]+)/i.exec(await mcpCall(`${app("zepto")}-list_saved_addresses`));
    if (!m) throw new Error("no Zepto address with the label home");
    await mcpCall(`${app("zepto")}-select_saved_address`, { addressId: m[1] });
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
  return { rows: rows.sort((a, b) => a.price - b.price), failed };
}

function table(rows: Row[], widths: number[], failed: string[], foot: string): string {
  if (!rows.length) return failed.length ? `OUTCOME: blocked (${failed.join("; ")})` : "OUTCOME: no-results";
  const lines = rows.map((r) => [r.app.padEnd(9), `₹${r.price}`.padEnd(7), ...r.cells.map((c, i) => (widths[i] ? c.slice(0, widths[i]).padEnd(widths[i]!) : c))].join(" "));
  const apps = [...new Set(rows.map((r) => r.app.toLowerCase()))].join("-and-");
  return [...lines, ...failed, foot, `(via ${apps})`].join("\n");
}

/** `food "dish"`: dishes near home on Swiggy and Zomato, cheapest first, with the IDs for a cart. */
export async function food(args: string[]): Promise<string> {
  const { rows, failed } = await gather([["Swiggy", swiggyDishes], ["Zomato", zomatoDishes]], args.join(" "));
  return table(rows, [5, 12, 44, 28, 0], failed, "Menu prices only. Fees, taxes and offers differ: compare the cart total before an order.");
}

/** `shop "item"`: grocery items near home on Instamart, Zepto and Blinkit, cheapest first. */
export async function shop(args: string[]): Promise<string> {
  const { rows, failed } = await gather([["Instamart", instamartItems], ["Zepto", zeptoItems], ["Blinkit", blinkitItems]], args.join(" "));
  return table(rows, [14, 46, 13, 0], failed, "Shelf prices only. Delivery and handling fees differ by app.");
}
