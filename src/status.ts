// `status`: which sources work on this machine. `usage`: calls, failures and credits from the logs.
import { existsSync, readFileSync } from "node:fs";
import { CONFIG_PATH, LOG, config, day, errText, flat, getJson, keyNames, monthSpend, opts, paid, run, spendRows } from "./core.ts";
import { blinkitSearch, mcpTools } from "./shop.ts";

type State = "ready" | "not set up" | "failed";
type Check = [source: string, state: State, detail: string];

interface TavilyUsage {
  key?: { usage?: number; limit?: number | null };
  account?: { current_plan?: string; plan_usage?: number; plan_limit?: number; paygo_usage?: number };
}

const short = (name: string) => name.split(":").slice(1).join(":");

async function tavily(): Promise<Check[]> {
  const names = keyNames("tavily");
  if (!names.length) return [["web: tavily", "not set up", "set TAVILY_API_KEY, or keys.tavily in the config"]];
  return Promise.all(
    names.map(async (name): Promise<Check> => {
      try {
        const d = await paid<TavilyUsage>("tavily", "https://api.tavily.com/usage", { only: name, timeout: 20, free: true });
        const paygo = d.account?.paygo_usage ? `; ${d.account.paygo_usage} of them are pay-as-you-go (billed)` : "";
        return [`web: tavily (${short(name)})`, "ready", `${d.account?.plan_usage ?? "?"} of ${d.account?.plan_limit ?? "?"} free credits used this month${paygo}`];
      } catch (e) {
        return [`web: tavily (${short(name)})`, "failed", flat(errText(e), 100)];
      }
    }),
  );
}

function exa(): Check[] {
  const names = keyNames("exa");
  if (!names.length) return [["web: exa", "not set up", "set EXA_API_KEY, or keys.exa in the config"]];
  const spent = monthSpend();
  const budget = config.budget?.exa;
  // Exa has no free balance call, so this is the count of this tool only.
  return names.map((name) => [`web: exa (${short(name)})`, "ready", `$${(spent.get(`exa:${short(name)}`) ?? 0).toFixed(3)} spent this month by this tool${budget === undefined ? "" : `, budget $${budget}`}`]);
}

async function scrapecreators(): Promise<Check[]> {
  const names = keyNames("scrapecreators");
  if (!names.length) return [["social: scrapecreators", "not set up", "set SCRAPECREATORS_API_KEY; the free backups still answer"]];
  return Promise.all(
    names.map(async (name): Promise<Check> => {
      try {
        const d = await paid<{ creditCount?: number }>("scrapecreators", "https://api.scrapecreators.com/v1/credit-balance", { only: name, timeout: 20, free: true });
        return [`social: scrapecreators (${short(name)})`, "ready", `${d.creditCount} credits left`];
      } catch (e) {
        return [`social: scrapecreators (${short(name)})`, "failed", flat(errText(e), 100)];
      }
    }),
  );
}

async function chrome(): Promise<Check> {
  if (!config.chrome) return ["chrome (Reddit replies, Google Maps)", "not set up", 'set "chrome" in the config to a logged-in Chrome'];
  try {
    const v = await getJson<{ Browser?: string }>(`${config.chrome}/json/version`, { timeout: 5 });
    return ["chrome (Reddit replies, Google Maps)", "ready", v.Browser ?? ""];
  } catch (e) {
    return ["chrome (Reddit replies, Google Maps)", "failed", flat(errText(e), 100)];
  }
}

async function foodApps(): Promise<Check> {
  if (!config.food) return ["food apps (Swiggy, Instamart, Zomato, Zepto)", "not set up", 'set "food" in the config to an MCP endpoint'];
  try {
    const tools = await mcpTools();
    const has = (word: string) => tools.some((t) => t.includes(word));
    const apps = ["swiggy-food", "instamart", "zomato", "zepto"].filter(has);
    return ["food apps (Swiggy, Instamart, Zomato, Zepto)", apps.length ? "ready" : "failed", `${tools.length} tools; apps: ${apps.join(", ") || "none"}`];
  } catch (e) {
    return ["food apps (Swiggy, Instamart, Zomato, Zepto)", "failed", flat(errText(e), 100)];
  }
}

async function blinkit(): Promise<Check> {
  if (!config.home) return ["blinkit", "not set up", 'set "home" (lat, lon) in the config'];
  try {
    await blinkitSearch<object>("milk");
    return ["blinkit", "ready", config.proxy ? "through the proxy" : "direct"];
  } catch (e) {
    return ["blinkit", "failed", `${flat(errText(e), 80)}${config.proxy ? "" : '; set "proxy" if Blinkit blocks this host'}`];
  }
}

async function github(): Promise<Check> {
  if (!Bun.which("gh")) return ["github", "not set up", "install the gh CLI and run `gh auth login`"];
  const r = await run(["gh", "auth", "status"], { timeout: 15 });
  return ["github", r.code === 0 ? "ready" : "failed", r.code === 0 ? "gh is logged in" : flat(r.stderr || r.stdout, 100)];
}

async function model(): Promise<Check> {
  if (!config.llm) return ["ask (agent search)", "not set up", 'set "llm" in the config to an OpenAI-compatible endpoint'];
  try {
    await paid<object>("llm", `${config.llm.url.replace(/\/$/, "")}/models`, { timeout: 15 });
    return ["ask (agent search)", "ready", `model ${config.llm.model}`];
  } catch (e) {
    return ["ask (agent search)", "failed", flat(errText(e), 100)];
  }
}

export async function status(): Promise<string> {
  const groups = await Promise.all([tavily(), exa(), scrapecreators(), chrome(), github(), foodApps(), blinkit(), model()]);
  const checks: Check[] = [
    ...groups.flatMap((g): Check[] => (typeof g[0] === "string" ? [g as Check] : (g as Check[]))),
    ["hacker news, x posts, link check", "ready", "free APIs, no key"],
    ["yt-dlp (YouTube backup)", Bun.which("yt-dlp") ? "ready" : "not set up", Bun.which("yt-dlp") ? "" : "optional; install yt-dlp"],
  ];
  const lines = checks.map(([source, state, detail]) => `${state.padEnd(10)} | ${source} | ${detail}`);
  return [`config: ${existsSync(CONFIG_PATH) ? CONFIG_PATH : "none (environment variables only)"}`, ...lines].join("\n");
}

interface LogRow {
  ts: number;
  cmd: string;
  routes?: string[];
  outcome?: string;
  secs?: number;
  remote?: boolean;
}

export async function usage(args: string[]): Promise<string> {
  const { o } = opts(args, ["days"]);
  const since = Date.now() / 1000 - Number(o.days ?? 7) * 86400;
  const rows: LogRow[] = [];
  if (existsSync(LOG)) {
    for (const line of readFileSync(LOG, "utf8").split("\n")) {
      try {
        const r = JSON.parse(line) as LogRow;
        if (r.ts >= since) rows.push(r);
      } catch {}
    }
  }
  if (!rows.length) return "OUTCOME: no-results (no calls in the log for this period)";
  const by = new Map<string, number[]>();
  for (const r of rows) {
    const k = `${r.cmd} | ${r.routes?.join(",") || "-"} | ${r.outcome}`;
    by.set(k, [...(by.get(k) ?? []), r.secs ?? 0]);
  }
  const out = ["command | route | outcome | calls | median s"];
  for (const k of [...by.keys()].sort()) {
    const v = by.get(k)!.sort((a, b) => a - b);
    out.push(`${k} | ${v.length} | ${v[Math.floor(v.length / 2)]!.toFixed(1)}`);
  }
  out.push(`calls: ${rows.length}, from another host over SSH: ${rows.filter((r) => r.remote).length}, days with calls: ${new Set(rows.map((r) => day(r.ts))).size}`);
  const spend = new Map<string, { sum: number; left?: number }>();
  for (const r of spendRows()) {
    if (r.ts < since) continue;
    const k = `${r.p} ${r.k}`;
    spend.set(k, { sum: (spend.get(k)?.sum ?? 0) + r.c, left: r.left ?? spend.get(k)?.left });
  }
  for (const [k, v] of spend) out.push(`${k}: used ${k.startsWith("exa") ? `$${v.sum.toFixed(3)}` : `${v.sum} credits`}${v.left === undefined ? "" : `, ${v.left} left`}`);
  return out.join("\n");
}
