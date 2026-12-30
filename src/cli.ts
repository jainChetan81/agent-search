#!/usr/bin/env bun
// agent-search: one search command for AI agents. Run `agent-search help`.
import { config, errText, flat, logRow, paidState, pool } from "./core.ts";
import { read, web } from "./web.ts";
import { credits, google, hn, hnthread, links, maps, reddit, thread, transcript, tweet, xfind, yt, ytcomments } from "./social.ts";
import { food, shop } from "./shop.ts";
import { ask, github } from "./ask.ts";
import { status, usage } from "./status.ts";

type Command = (args: string[]) => Promise<string>;

const HELP = `agent-search: one search command for AI agents. Each job tries the best route, then a backup.

Web
  web WORDS [--when day|week|month|year] [--site DOMAIN] [--max N] [--provider tavily|exa] [--both]
                                              find pages (one provider; the other is the backup; --both asks both)
  read URL [URL ...] [--max CHARS]            page text; Reddit, YouTube, X and Hacker News links go to their own reader
  google WORDS [--when last-week|last-month|last-year]   Google results (ScrapeCreators, then the web providers)
  ask QUESTION [--depth deep]                 agent search: plans searches, reads pages, answers with sources

Social
  reddit WORDS [--t week|month|year|all] [--sub NAME]    find threads (ScrapeCreators, then Chrome)
  thread URL [URL ...] [--max N]              threads with comments and replies (Chrome, then ScrapeCreators)
  yt WORDS [--when this_week|this_month|this_year|any]   find videos (ScrapeCreators, then yt-dlp)
  transcript URL                              captions as text (ScrapeCreators, then Tavily, then yt-dlp)
  ytcomments URL [--max N]                    top comments (ScrapeCreators, then yt-dlp)
  xfind WORDS [--when week|month|year]        find X posts (Tavily, then Google)
  tweet URL [URL ...]                         read X posts (FxTwitter, then ScrapeCreators)
  hn WORDS [--when week|month|year|all] [--sort points|date]   Hacker News stories
  hnthread ID_OR_URL [...] [--max N]          Hacker News thread with comments

Code, places, food
  github WORDS [--type repos|issues|code]     GitHub search (gh CLI)
  maps PLACE WORDS                            Google Maps rating, review count, one review line (Chrome)
  food DISH                                   dishes near home on Swiggy and Zomato, cheapest first
  shop ITEM                                   grocery items near home on Instamart, Zepto and Blinkit, cheapest first

Tools
  each CMD "ARG 1" "ARG 2" ... [--opt V]      one call of CMD for each ARG
  links URL [URL ...]   (or: links - < FILE)  check that each link is live, before you cite it
  status                                      which sources work on this machine
  credits                                     ScrapeCreators balance of each key
  usage [--days N]                            calls, routes, failures and credits from the log

Every result line carries a date and a link where the source has them. The last line names the route: (via NAME).
A failure prints OUTCOME: no-results | blocked | error, with the reason.
Paid answers are kept (web 6 h, pages 24 h, social 1 h, transcripts 7 days). AGENT_SEARCH_FRESH=1 skips the kept answer.
AGENT_SEARCH_NO_SC=1 turns ScrapeCreators off. AGENT_SEARCH_NO_CHROME=1 turns the Chrome routes off.
Setup: README.md. Config: ~/.config/agent-search/config.json`;

const COMMANDS: Record<string, Command> = {
  web, read, google, ask, reddit, thread, yt, transcript, ytcomments, xfind, tweet, hn, hnthread, github, maps, food, shop, links, credits, usage,
  status: () => status(),
  each,
};
const NO_ARGS = ["status", "credits", "usage", "links"];
/** Chrome routes share one browser; run them one at a time. */
const ONE_AT_A_TIME = ["reddit", "thread", "maps"];

/** One line in the call log: command, routes, outcome, seconds. `usage` reads it. */
function record(cmd: string, out: string, t0: number): void {
  logRow({
    ts: Math.round(Date.now() / 1000),
    cmd,
    routes: [...new Set([...out.matchAll(/^\(via ([a-z-]+)/gm)].map((m) => m[1]!))],
    outcome: /OUTCOME: ([a-z-]+)/.exec(out)?.[1] ?? "ok",
    secs: Math.round((Date.now() - t0) / 100) / 10,
    credits: paidState.credits,
    ...(paidState.key ? { key: paidState.key } : {}),
    ...(paidState.cached && !paidState.paid ? { cached: true } : {}),
    remote: Boolean(process.env.SSH_CONNECTION),
  });
}

async function each(args: string[]): Promise<string> {
  const cmd = args[0] ?? "";
  const flags: string[] = [];
  const pos: string[] = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i]!.startsWith("--") && args[i + 1] !== undefined) flags.push(args[i]!, args[++i]!);
    else pos.push(args[i]!);
  }
  const fn = COMMANDS[cmd];
  if (!fn || ["each", "links", "usage", "credits", "status", "ask"].includes(cmd) || !pos.length) {
    process.exitCode = 2;
    return 'OUTCOME: error (use: each CMD "ARG 1" "ARG 2" [--opt V]; CMD is a find or read command)';
  }
  const parts = await pool(pos, ONE_AT_A_TIME.includes(cmd) ? 1 : 4, async (a) => {
    const t0 = Date.now();
    let text: string;
    try {
      text = await fn([a, ...flags]);
    } catch (e) {
      text = `OUTCOME: error (${flat(errText(e), 200)})`;
    }
    record(cmd, text, t0);
    return `=== ${cmd} ${a} ===\n${text.trim()}\n`;
  });
  if (parts.some((t) => t.includes("OUTCOME: error"))) process.exitCode = 1;
  return parts.join("\n");
}

async function main(): Promise<void> {
  const [cmd = "help", ...args] = process.argv.slice(2);
  const fn = COMMANDS[cmd];
  const hasWords = args.some((a) => !a.startsWith("--"));
  if (!fn || (!hasWords && !NO_ARGS.includes(cmd))) {
    console.log(HELP);
    process.exitCode = ["help", "--help", "-h"].includes(cmd) ? 0 : 2;
    return;
  }
  if (config.ssh) {
    // A host with no keys of its own: run the command on the host that has them. One connection serves 10 minutes of calls.
    const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
    const ssh = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ControlMaster=auto", "-o", "ControlPath=~/.ssh/agent-search-%C", "-o", "ControlPersist=600", config.ssh];
    const p = Bun.spawn([...ssh, `~/.local/bin/agent-search ${[cmd, ...args].map(quote).join(" ")}`], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    process.exitCode = await p.exited;
    return;
  }
  const t0 = Date.now();
  let out: string;
  try {
    out = await fn(args);
  } catch (e) {
    out = `OUTCOME: error (${flat(errText(e), 200)})`;
    process.exitCode = 1;
  }
  if (paidState.allOut.includes("scrapecreators")) out += "\nNOTE: ScrapeCreators credits are out. Backup routes answered this call. Tell the owner once.";
  console.log(out);
  if (cmd !== "usage" && cmd !== "each") record(cmd, out, t0); // each: every call inside it writes its own line
}

await main();
