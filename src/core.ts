// Shared parts: config, keys, paid calls (cache, budget, key rotation), HTTP, and small text helpers.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type Provider = "tavily" | "exa" | "scrapecreators" | "llm";

export interface Config {
  /** Command prefix that puts one secret in AGENT_SEARCH_KEY for a child, for example a vault CLI. `{item}` is the key name. */
  wrap?: string[];
  /** Keys in the order of use. Each entry is `env:NAME`, `cmd:COMMAND` (prints the key) or `wrap:ITEM`. */
  keys?: Partial<Record<Provider, string[]>>;
  /** Most to spend for each key in one month: Tavily and ScrapeCreators in credits, Exa in US dollars. */
  budget?: Partial<Record<Provider, number>>;
  /** Order of the web providers. The first one answers; the next ones are backups. */
  web?: ("tavily" | "exa")[];
  /** Chrome DevTools address of a logged-in Chrome, for Reddit and Google Maps. */
  chrome?: string;
  /** HTTP proxy for sites that block this host (Blinkit, yt-dlp). */
  proxy?: string;
  /** Delivery location for Blinkit. */
  home?: { lat: number; lon: number };
  /** MCP endpoint with the food apps, and the tool-name prefix of each app. `zomatoArea` is the area part of a zomato.com link, for the Chrome backup. */
  food?: { url: string; swiggy?: string; instamart?: string; zomato?: string; zepto?: string; zomatoArea?: string };
  /** OpenAI-compatible endpoint for `ask`. */
  llm?: { url: string; model: string };
  /** Run every command on this SSH host instead (a host with no keys of its own). */
  ssh?: string;
}

const HOME = homedir();
export const CONFIG_PATH = process.env.AGENT_SEARCH_CONFIG ?? join(HOME, ".config/agent-search/config.json");
export const STATE_DIR = process.env.AGENT_SEARCH_STATE ?? join(HOME, ".local/state/agent-search");
export const CACHE_DIR = process.env.AGENT_SEARCH_CACHE ?? join(HOME, ".cache/agent-search");
export const LOG = join(STATE_DIR, "log.jsonl");
const SPEND = join(STATE_DIR, "spend.jsonl");
export const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

function loadConfig(): Config {
  if (!existsSync(CONFIG_PATH)) return {};
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as Config;
  } catch (e) {
    throw new Error(`bad JSON in ${CONFIG_PATH}: ${String(e)}`);
  }
}
export const config = loadConfig();

// ---------------- text helpers
/** A progress line for the caller. It goes to stderr, so stdout holds results only. */
export function note(msg: string): void {
  process.stderr.write(`# ${msg}\n`);
}

/** One line of at most n characters. */
export function flat(s: unknown, n: number): string {
  return String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
}

/** YYYY-MM-DD from Unix seconds or from a date text. */
export function day(ts: unknown): string {
  const n = Number(ts);
  if (ts !== null && ts !== "" && Number.isFinite(n)) return new Date(n * 1000).toISOString().slice(0, 10);
  return String(ts ?? "?").slice(0, 10) || "?";
}

/** Split `--name value` pairs (only the given names) from the other arguments. */
export function opts(args: string[], names: string[]): { o: Record<string, string>; pos: string[] } {
  const o: Record<string, string> = {};
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const next = args[i + 1];
    if (a.startsWith("--") && names.includes(a.slice(2)) && next !== undefined) {
      o[a.slice(2)] = next;
      i++;
    } else pos.push(a);
  }
  return { o, pos };
}

export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Run fn on each item, n at a time. Results keep the order of the items. */
export async function pool<T, R>(items: T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

// ---------------- HTTP and child processes
export class HttpError extends Error {
  constructor(public status: number, public body: string, url: string) {
    super(`HTTP ${status} from ${new URL(url).host}: ${flat(body, 140)}`);
  }
}

interface Req {
  headers?: Record<string, string>;
  /** Sent as JSON with POST. */
  body?: unknown;
  /** Seconds. Default 60. */
  timeout?: number;
  /** Send through `config.proxy`. */
  proxy?: boolean;
}

export async function getText(url: string, req: Req = {}): Promise<string> {
  const r = await fetch(url, {
    method: req.body === undefined ? "GET" : "POST",
    headers: { "user-agent": UA, ...(req.body === undefined ? {} : { "content-type": "application/json" }), ...req.headers },
    body: req.body === undefined ? undefined : JSON.stringify(req.body),
    signal: AbortSignal.timeout((req.timeout ?? 60) * 1000),
    proxy: req.proxy ? config.proxy : undefined,
  });
  const text = await r.text();
  if (!r.ok) throw new HttpError(r.status, text, url);
  return text;
}

/** Fetch JSON. T names the fields the caller reads; nothing checks it at run time, so read fields with `?.`. */
export async function getJson<T>(url: string, req: Req = {}): Promise<T> {
  return JSON.parse(await getText(url, req)) as T;
}

export interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run a command without a shell. A timeout (seconds) kills it and returns code 124. */
export async function run(cmd: string[], o: { timeout?: number; input?: string; cwd?: string; proxy?: boolean } = {}): Promise<Ran> {
  const env = { ...process.env };
  if (o.proxy && config.proxy) Object.assign(env, { HTTP_PROXY: config.proxy, HTTPS_PROXY: config.proxy, http_proxy: config.proxy, https_proxy: config.proxy });
  let timedOut = false;
  try {
    const p = Bun.spawn(cmd, { stdin: o.input === undefined ? "ignore" : new Blob([o.input]), stdout: "pipe", stderr: "pipe", cwd: o.cwd, env });
    const timer = setTimeout(() => {
      timedOut = true;
      p.kill();
    }, (o.timeout ?? 60) * 1000);
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    clearTimeout(timer);
    return { code: timedOut ? 124 : code, stdout, stderr };
  } catch (e) {
    return { code: 127, stdout: "", stderr: errText(e) };
  }
}

// ---------------- keys
interface KeyKind {
  env: string;
  header: (key: string) => Record<string, string>;
  /** What one answer cost, in the unit of `config.budget`. */
  cost: (d: unknown) => number;
}

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const xApiKey = (key: string) => ({ "x-api-key": key });
const KINDS: Record<Provider, KeyKind> = {
  tavily: { env: "TAVILY_API_KEY", header: bearer, cost: (d) => (d as { usage?: { credits?: number } }).usage?.credits ?? 1 },
  exa: { env: "EXA_API_KEY", header: xApiKey, cost: (d) => (d as { costDollars?: { total?: number } }).costDollars?.total ?? 0.007 },
  scrapecreators: { env: "SCRAPECREATORS_API_KEY", header: xApiKey, cost: () => 1 },
  llm: { env: "AGENT_SEARCH_LLM_KEY", header: bearer, cost: () => 0 },
};

/** Key names of a provider, in the order of use. No config: one key from the environment variable. */
export function keyNames(p: Provider): string[] {
  const set = config.keys?.[p];
  if (set) return set;
  return process.env[KINDS[p].env] ? [`env:${KINDS[p].env}`] : [];
}

const cmdKeys = new Map<string, string>();

/** One HTTP call with a key. A `wrap:` key stays in a child process; this process never holds it. */
async function withKey(p: Provider, name: string, url: string, body: unknown, timeout: number): Promise<string> {
  const [kind, ...rest] = name.split(":");
  const ref = rest.join(":");
  if (kind === "wrap") {
    if (!config.wrap) throw new Error("config.wrap is not set");
    const cmd = [...config.wrap.map((w) => w.replace("{item}", ref)), process.execPath, import.meta.path];
    for (const attempt of [1, 2]) {
      const r = await run(cmd, { input: JSON.stringify({ p, url, body, timeout }), timeout: timeout + 30 });
      try {
        const out = JSON.parse(r.stdout) as { status?: number; body?: string; error?: string };
        if (out.error) throw new Error(out.error);
        if ((out.status ?? 500) >= 400) throw new HttpError(out.status ?? 500, out.body ?? "", url);
        return out.body ?? "";
      } catch (e) {
        // Two vault lookups at the same time can fail before the request starts. Try one more time.
        if (!(e instanceof SyntaxError) || attempt === 2) throw e instanceof SyntaxError ? new Error(`key lookup failed (${flat(r.stderr || r.stdout, 120)})`) : e;
        await Bun.sleep(500);
      }
    }
  }
  let key = "";
  if (kind === "env") key = process.env[ref] ?? "";
  else if (kind === "cmd") {
    key = cmdKeys.get(ref) ?? (await run(ref.split(" "), { timeout: 20 })).stdout.trim();
    cmdKeys.set(ref, key);
  }
  if (!key) throw new Error(`no key from ${name}`);
  return getText(url, { headers: KINDS[p].header(key), body, timeout });
}

/** The child of a `wrap:` key: one request, one JSON line out. The secret is in AGENT_SEARCH_KEY. */
async function fetchChild(): Promise<void> {
  const req = JSON.parse(await Bun.stdin.text()) as { p: Provider; url: string; body?: unknown; timeout: number };
  let out: { status?: number; body?: string; error?: string };
  try {
    out = { status: 200, body: await getText(req.url, { headers: KINDS[req.p].header(process.env.AGENT_SEARCH_KEY ?? ""), body: req.body, timeout: req.timeout }) };
  } catch (e) {
    out = e instanceof HttpError ? { status: e.status, body: e.body } : { error: errText(e) };
  }
  console.log(JSON.stringify(out));
}

// ---------------- spend, budget and the "no credits" mark
interface SpendRow {
  ts: number;
  p: Provider;
  k: string;
  c: number;
  /** ScrapeCreators: credits left after the call. */
  left?: number;
}

function month(ts: number): string {
  return new Date(ts * 1000).toISOString().slice(0, 7);
}

export function spendRows(): SpendRow[] {
  if (!existsSync(SPEND)) return [];
  const rows: SpendRow[] = [];
  for (const line of readFileSync(SPEND, "utf8").split("\n")) {
    if (!line) continue;
    try {
      rows.push(JSON.parse(line) as SpendRow);
    } catch {}
  }
  return rows;
}

/** What each key spent this month: `provider:key` to total. */
export function monthSpend(): Map<string, number> {
  const now = month(Date.now() / 1000);
  const sum = new Map<string, number>();
  for (const r of spendRows()) if (month(r.ts) === now) sum.set(`${r.p}:${r.k}`, (sum.get(`${r.p}:${r.k}`) ?? 0) + r.c);
  return sum;
}

function append(path: string, row: object): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, JSON.stringify(row) + "\n");
  } catch {}
}
export const logRow = (row: object) => append(LOG, row);

const OUT_SECS = 3600; // try a key with no credits again after this time
const outPath = (p: Provider, k: string) => join(STATE_DIR, `out-${p}-${k.replace(/[^\w.-]/g, "_")}`);

/** Is the key marked "no credits"? With `mark`, set or clear the mark. */
export function keyOut(p: Provider, k: string, mark?: boolean): boolean {
  const path = outPath(p, k);
  try {
    if (mark === undefined) return Date.now() - statSync(path).mtimeMs < OUT_SECS * 1000;
    if (mark) {
      mkdirSync(STATE_DIR, { recursive: true });
      writeFileSync(path, "");
    } else rmSync(path, { force: true });
  } catch {}
  return false;
}

function creditsOut(text: unknown): boolean {
  const t = String(text ?? "").toLowerCase();
  return t.includes("credit") && ["exhaust", "insufficient", "out of", "no credit", "not enough", "run out", "ran out", "empty", "limit"].some((w) => t.includes(w));
}

/** Facts about the last paid calls of this run, for the call log and the final note. */
export const paidState: { credits: number | null; key: string | null; allOut: Provider[]; cached: number; paid: number } = {
  credits: null,
  key: null,
  allOut: [],
  cached: 0,
  paid: 0,
};

interface PaidOpts {
  body?: unknown;
  /** Seconds. Default 60. */
  timeout?: number;
  /** Keep the answer this many seconds, so the same call costs nothing the next time. 0: no cache. */
  ttl?: number;
  /** Use only this key. */
  only?: string;
  /** The call costs nothing (a balance check): do not record a cost. */
  free?: boolean;
}

/**
 * One paid API call. Use it for every call that costs credits.
 * It answers from the cache when it can, skips keys that are out of credits or over the month budget,
 * goes to the next key on 401, 402, 429, 432 and 433, and records the cost.
 * It throws when no key can answer; the caller then uses its backup route.
 */
export async function paid<T>(p: Provider, url: string, o: PaidOpts = {}): Promise<T> {
  const file = join(CACHE_DIR, createHash("sha256").update(`${p}\n${url}\n${JSON.stringify(o.body ?? null)}`).digest("hex") + ".json");
  if (o.ttl && process.env.AGENT_SEARCH_FRESH !== "1") {
    try {
      if (Date.now() - statSync(file).mtimeMs < o.ttl * 1000) {
        paidState.cached++;
        return JSON.parse(readFileSync(file, "utf8")) as T;
      }
    } catch {}
  }
  const names = o.only ? [o.only] : keyNames(p);
  if (!names.length) throw new Error(`${p} is not set up (no key)`);
  const budget = config.budget?.[p];
  const spent = budget === undefined ? null : monthSpend();
  let last = `${p}: every key is out of credits or over its month budget`;
  for (const name of names) {
    const k = name.split(":").slice(1).join(":");
    if (!o.only && keyOut(p, k)) continue;
    if (!o.only && budget !== undefined && (spent?.get(`${p}:${k}`) ?? 0) >= budget) {
      last = `${p}: month budget reached (${budget})`;
      continue;
    }
    let text: string;
    try {
      text = await withKey(p, name, url, o.body, o.timeout ?? 60);
    } catch (e) {
      if (!(e instanceof HttpError) || ![401, 402, 429, 432, 433].includes(e.status)) throw e;
      if (e.status !== 401 && e.status !== 429) keyOut(p, k, true);
      last = e.message;
      if (names.length > 1) note(`${p} key ${k} failed (HTTP ${e.status}); using the next key`);
      continue;
    }
    const d = JSON.parse(text) as T & { message?: unknown; error?: unknown; detail?: unknown; credits_remaining?: number };
    if (p === "scrapecreators" && (creditsOut(d.message) || creditsOut(d.error) || creditsOut(d.detail))) {
      keyOut(p, k, true);
      continue;
    }
    keyOut(p, k, false);
    paidState.paid++;
    const left = typeof d.credits_remaining === "number" ? d.credits_remaining : undefined;
    if (left !== undefined) {
      paidState.credits = left;
      paidState.key = k;
      note(`scrapecreators credits left: ${left} (${k})`);
    }
    const cost = o.free ? 0 : KINDS[p].cost(d);
    if (cost) append(SPEND, { ts: Math.round(Date.now() / 1000), p, k, c: cost, ...(left === undefined ? {} : { left }) });
    if (o.ttl) {
      try {
        mkdirSync(CACHE_DIR, { recursive: true });
        writeFileSync(file, text);
      } catch {}
    }
    return d;
  }
  if (!paidState.allOut.includes(p)) paidState.allOut.push(p);
  throw new Error(last);
}

// Run as a script, this file is the child of a `wrap:` key (see withKey).
if (import.meta.main) await fetchChild();
