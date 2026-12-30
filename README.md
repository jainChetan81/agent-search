# agent-search

One search command for AI agents. It covers the open web, Reddit, YouTube, X, Hacker News, GitHub, Google Maps, and Indian food and grocery apps.

Each job tries the best route first, then a backup. Every source is optional: a source with no key or login is skipped, and the others still work.

```
agent-search web "bun 1.4 release notes"
agent-search reddit "bun vs node in production" --t year
agent-search read https://bun.com/blog/bun-v1.4
agent-search ask "Is Firecrawl Local a full replacement for self-hosted Firecrawl?"
agent-search status
```

## Why

An agent with one search tool gets one view of the web. Search snippets are not page text, Reddit blocks most fetch tools, and each paid API fails in its own way.

This tool gives the agent one command with stable output:

- Each result line carries a date and a link where the source has them.
- The last line names the route that answered: `(via tavily)`.
- A failure is one line: `OUTCOME: no-results`, `OUTCOME: blocked (reason)` or `OUTCOME: error (reason)`.
- Progress notes go to stderr. Results go to stdout.

## Install

You need [Bun](https://bun.sh). The tool is tested with Bun 1.4 on Linux and has no other dependencies.

```
bun install -g github:jainChetan81/agent-search
agent-search status
```

Or from a clone:

```
git clone https://github.com/jainChetan81/agent-search
ln -s "$PWD/agent-search/src/cli.ts" ~/.local/bin/agent-search
```

`search` is a second name for the same command.

## Commands

| Command | Result | Routes, in order |
| --- | --- | --- |
| `web WORDS` | Pages for a query | Tavily, then Exa |
| `read URL...` | Page text | Exa, then Tavily. Reddit, YouTube, X and Hacker News links go to their own reader |
| `google WORDS` | Google results | ScrapeCreators, then the web providers |
| `ask QUESTION` | One answer with sources | A model plans searches, reads pages, and answers |
| `reddit WORDS` | Threads | ScrapeCreators, then Chrome |
| `thread URL...` | Thread with comments and replies | Chrome, then ScrapeCreators |
| `yt WORDS` | Videos | ScrapeCreators, then yt-dlp |
| `transcript URL` | Captions as text | ScrapeCreators, then Tavily, then yt-dlp |
| `ytcomments URL` | Top comments | ScrapeCreators, then yt-dlp |
| `xfind WORDS` | X posts | Tavily, then Google |
| `tweet URL...` | Full X post | FxTwitter, then ScrapeCreators |
| `hn WORDS`, `hnthread ID` | Hacker News stories and threads | Free APIs |
| `github WORDS` | Repos, issues or code | `gh` CLI |
| `maps PLACE` | Google Maps rating and review count | Chrome |
| `food DISH` | Dishes near home, cheapest first | Swiggy and Zomato (MCP); swiggy.com and zomato.com in Chrome are the backups |
| `shop ITEM` | Grocery items near home, cheapest first | Instamart and Zepto (MCP), Blinkit; Instamart in Chrome is the backup |
| `each CMD "A" "B"` | One call of CMD for each argument | |
| `links URL...` | Which links are live | Free checks |
| `status` | Which sources work on this machine | |
| `credits`, `usage` | Balances; calls, failures and spend | |

Run `agent-search help` for all options.

## Setup for each source

Start with no setup: Hacker News, X post reads, link checks and GitHub (with `gh`) work at once. Add the rest as you need them. `agent-search status` shows what is ready.

| Source | What it needs |
| --- | --- |
| Web search and page text | `TAVILY_API_KEY` or `EXA_API_KEY`. One is enough; with both, the second is the backup |
| Reddit search, YouTube, Google results | `SCRAPECREATORS_API_KEY`. Without it, Chrome and yt-dlp answer |
| Reddit threads with replies, Google Maps, backups for Swiggy, Instamart and Zomato | `chrome` in the config: a Chrome with remote debugging, logged in to Reddit and Instamart |
| GitHub | The `gh` CLI, logged in |
| YouTube backup | `yt-dlp` on the PATH |
| Food and grocery apps | `food` in the config: an MCP endpoint that serves the Swiggy, Zomato and Zepto tools |
| Blinkit | `home` in the config. Add `proxy` if Blinkit blocks your host |
| `ask` | `llm` in the config: any OpenAI-compatible endpoint |

### Config file

The config is optional. Its place is `~/.config/agent-search/config.json`; see [config.example.json](config.example.json).

| Field | Meaning |
| --- | --- |
| `keys` | Keys for each provider, in the order of use. An entry is `env:NAME`, `cmd:COMMAND` (the command prints the key) or `wrap:ITEM` |
| `wrap` | A command prefix that puts one secret in `AGENT_SEARCH_KEY` for a child process. `{item}` is the key name. Use it with a vault CLI, so the main process never holds a key |
| `budget` | Most to spend for each key in one month. Tavily and ScrapeCreators count credits; Exa counts US dollars |
| `web` | Order of the web providers. Default: `["tavily", "exa"]` |
| `chrome` | Chrome DevTools address, for example `http://127.0.0.1:9222` |
| `proxy` | HTTP proxy for Blinkit and yt-dlp |
| `home` | `lat` and `lon` of the delivery location, for Blinkit |
| `food` | `url` of the MCP endpoint. `swiggy`, `instamart`, `zomato` and `zepto` set the tool-name prefix of each app. `zomatoArea` is the area part of a zomato.com link, such as `bangalore/delivery-in-indiranagar`, for the Chrome backup |
| `llm` | `url` and `model` for `ask` |
| `ssh` | Run every command on this SSH host. Use it on a machine with no keys |

Example of `wrap`, for a vault CLI that runs a command with one secret in its environment:

```json
{
  "wrap": ["my-vault", "run", "{item}", "AGENT_SEARCH_KEY=password", "--"],
  "keys": { "tavily": ["wrap:tavily-key-1", "wrap:tavily-key-2"] }
}
```

For each paid call, the tool runs `my-vault run tavily-key-1 AGENT_SEARCH_KEY=password -- bun src/core.ts`. The child makes the request and prints the answer.

## Credit rules

Tavily, Exa and ScrapeCreators cost credits. The tool spends them with care:

1. **One provider answers.** `web` asks the first provider only. The second runs when the first fails or returns fewer than 3 results. `--both` asks both.
2. **Answers are kept.** The same call again costs nothing: web results for 6 hours, page text for 24 hours, social results for 1 hour, transcripts for 7 days. `AGENT_SEARCH_FRESH=1` skips the kept answer.
3. **Free routes go first where they are as good.** Reddit threads use Chrome before ScrapeCreators. X posts use FxTwitter. Hacker News is free.
4. **A month budget for each key.** At the budget, the key is skipped and the next key or provider answers.
5. **Key rotation.** A key that is out of credits is skipped for 1 hour. The next key answers.
6. **The spend is on record.** `usage` shows what each key spent. `status` shows the Tavily and ScrapeCreators balances.

## For agents

Put this in your agent instructions (`AGENTS.md`, `CLAUDE.md`):

```
Web and social search: use `agent-search` (run `agent-search help` once).
- Find: web, reddit, yt, xfind, hn, github, google. Read: read, thread, transcript, tweet, hnthread.
- Several queries: `agent-search each web "query 1" "query 2"`.
- A search line is not a read. Open a source before you cite it.
- OUTCOME: blocked means "could not read", not "nothing there".
- Check links before you cite them: `agent-search links URL...`.
```

`food` and `shop` only search. They never fill a cart or place an order.

The Chrome backups give less than the MCP tools. Instamart rows have no cart IDs, and the site blocks some calls in a row. Zomato rows are restaurants that serve the dish, with the cost for one person, not dish prices.

## How it is built

- `src/core.ts`: config, keys, and `paid()`, the one function that every paid call uses (cache, budget, key rotation, spend log).
- `src/web.ts`: `web` and `read`.
- `src/social.ts`: Reddit, YouTube, X, Hacker News, Google, links.
- `src/chrome.ts`: a small Chrome DevTools client; Reddit and Google Maps page readers.
- `src/shop.ts`: MCP client; food and grocery search.
- `src/ask.ts`: agent search and GitHub search.
- `src/status.ts`: `status` and `usage`.

State is in `~/.local/state/agent-search` (call log, spend log). Kept answers are in `~/.cache/agent-search`.

Checks: `bun install`, then `bun run check` and `bun test`.

## Ideas from other tools

- [last30days-skill](https://github.com/mvanhorn/last30days-skill): use the backup when the first route returns too few results, not only when it fails.
- [Agent-Reach](https://github.com/Panniantong/Agent-Reach): one command that shows which sources work.
- [mcp-omnisearch](https://github.com/spences10/mcp-omnisearch): a provider with no key is skipped, and the rest keep working.

## License

MIT
