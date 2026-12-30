// Social commands: Reddit, YouTube, X, Hacker News, Google and Google Maps reads. Each job tries the best route, then a fallback.
// Every function returns the lines to print. Progress lines go to stderr through note().
// Every result line carries a date and a link.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromeReady, mapsSearch, redditRead, redditSearch } from "./chrome.ts";
import { webHits } from "./web.ts";
import { HttpError, UA, day, errText, flat, getJson, keyNames, keyOut, note, opts, paid, pool, run } from "./core.ts";

// ---------------- paid helpers
/** ScrapeCreators call through the shared key rotation and cache. Turned off by AGENT_SEARCH_NO_SC or SOCIAL_NO_SC. */
function sc<T>(path: string, params: Record<string, string | number | undefined> = {}, ttl = 3600): Promise<T> {
  if (process.env.AGENT_SEARCH_NO_SC || process.env.SOCIAL_NO_SC) {
    return Promise.reject(new Error("scrapecreators is off (AGENT_SEARCH_NO_SC)"));
  }
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") q.set(k, String(v));
  const qs = q.toString();
  const url = "https://api.scrapecreators.com" + path + (qs ? "?" + qs : "");
  return paid<T>("scrapecreators", url, { timeout: 90, ttl });
}

function tavily<T>(endpoint: string, body: Record<string, unknown>, ttl = 3600): Promise<T> {
  return paid<T>("tavily", "https://api.tavily.com/" + endpoint, { body: { ...body, include_usage: true }, ttl });
}

// ---------------- response shapes
interface RedditPost {
  created_utc?: number;
  subreddit?: string;
  score?: number;
  num_comments?: number;
  title?: string;
  permalink?: string;
  selftext?: string;
  author?: string;
  body?: string;
}
interface RedditSearchResp {
  posts?: RedditPost[];
}
interface RedditCommentsResp {
  post?: RedditPost;
  comments?: RedditPost[];
  more?: { has_more?: boolean };
}
interface ArcticPost {
  permalink?: string;
  title?: string;
}
interface YtVideo {
  publishedTime?: string;
  publishedTimeText?: string;
  viewCountInt?: number;
  channel?: { title?: string };
  title?: string;
  url?: string;
}
interface YtSearchResp {
  videos?: YtVideo[];
}
interface YtTranscriptResp {
  transcript_only_text?: string;
  transcript?: { text?: string }[];
  language?: string;
}
interface YtCommentSc {
  likes?: number;
  engagement?: { likes?: number };
  author?: { name?: string };
  publishedTime?: string;
  content?: string;
}
interface YtCommentsResp {
  comments?: YtCommentSc[];
}
interface YtDlpComment {
  like_count?: number;
  author?: string;
  timestamp?: number;
  text?: string;
}
interface YtDlpInfo {
  comments?: YtDlpComment[];
}
interface TavilyResult {
  url?: string;
  title?: string;
  content?: string;
  raw_content?: string;
}
interface TavilyResp {
  results?: TavilyResult[];
}
interface GoogleScResult {
  url?: string;
  title?: string;
  description?: string;
}
interface GoogleScResp {
  results?: GoogleScResult[];
}
interface FxTweet {
  text?: string;
  author?: { screen_name?: string };
  created_at?: string;
  likes?: number;
  replies?: number;
  views?: number;
}
interface FxResp {
  tweet?: FxTweet;
}
interface ScTweetResp {
  legacy?: { created_at?: string; favorite_count?: number; reply_count?: number; full_text?: string };
  note_tweet?: { note_tweet_results?: { result?: { text?: string } } };
}
interface HnHit {
  created_at_i?: number;
  points?: number;
  num_comments?: number;
  title?: string;
  objectID?: string;
  url?: string;
}
interface HnSearchResp {
  hits?: HnHit[];
}
interface HnItem {
  id?: number;
  by?: string;
  time?: number;
  text?: string;
  deleted?: boolean;
  dead?: boolean;
  kids?: number[];
  parent?: number;
  title?: string;
  score?: number;
  children?: HnTreeChild[];
  created_at_i?: number;
  points?: number;
  author?: string;
}
interface HnTreeChild {
  author?: string;
  created_at_i?: number;
  text?: string;
  children?: HnTreeChild[];
}
interface OembedResp {
  title?: string;
}

// ---------------- Reddit
export async function reddit(args: string[]): Promise<string> {
  const { o, pos } = opts(args, ["t", "sub"]);
  let q = pos.join(" ");
  if (o.sub) q = `subreddit:${o.sub} ${q}`;
  let posts: RedditPost[];
  try {
    const d = await sc<RedditSearchResp>("/v1/reddit/search", { query: q, sort: "relevance", timeframe: o.t ?? "month" }, 3600);
    posts = d.posts ?? [];
  } catch (e) {
    if (!chromeReady()) throw e;
    note(`scrapecreators failed (${flat(errText(e), 80)}); using chrome`);
    const out = (await redditSearch(pos, { t: o.t ?? "month", sub: o.sub })).trim();
    const lines: string[] = [];
    lines.push(out || "OUTCOME: blocked (no results from ScrapeCreators or chrome)");
    if (out && !out.includes("OUTCOME:")) {
      const dated = out.split("\n").every((l) => /^\d{4}-\d\d-\d\d \| /.test(l));
      lines.push(dated ? "(via chrome)" : "(via chrome; some lines have no dates or scores)");
    }
    return lines.join("\n");
  }
  if (!posts.length) return "OUTCOME: no-results";
  const lines = posts.map(
    (p) =>
      `${day(p.created_utc)} | r/${p.subreddit} | ${p.score} pts | ${p.num_comments} comments | ${flat(p.title, 120)} | https://www.reddit.com${p.permalink}`,
  );
  lines.push("(via scrapecreators)");
  return lines.join("\n");
}

/** ScrapeCreators needs the full thread link; a short /comments/ID link returns an empty post. */
async function fullLink(u: string): Promise<string> {
  const s = (u.split("?")[0] ?? "").replace(/\/+$/, "") + "/";
  if (/\/r\/[^/]+\/comments\/[^/]+\/[^/]+\/$/.test(s)) return s;
  const m = /comments\/([a-z0-9]+)/.exec(s);
  if (!m) return s;
  try {
    const d = await getJson<{ data?: ArcticPost[] }>(
      "https://arctic-shift.photon-reddit.com/api/posts/ids?ids=" + m[1],
      { timeout: 20 },
    );
    const link = d.data?.[0]?.permalink;
    return link ? "https://www.reddit.com" + link : s;
  } catch {
    return s;
  }
}

export async function thread(args: string[]): Promise<string> {
  const { o, pos: urls } = opts(args, ["max"]);
  const n = Number.parseInt(o.max ?? "30", 10);
  const out: string[] = [];
  const p = (s: string) => out.push(s);
  let left = [...urls];
  if (chromeReady()) {
    let text = "";
    try {
      text = await redditRead(left.slice(0, 10), n);
    } catch {
      text = "";
    }
    const done: string[] = [];
    for (const block of text.split(/^## /m).slice(1)) {
      if (block.includes("OUTCOME: blocked")) continue;
      for (const u of left) {
        const m = /comments\/([a-z0-9]+)/.exec(u);
        if (m && block.includes("/comments/" + m[1]) && !done.includes(u)) {
          p("## " + block.trimEnd() + "\n(via chrome)\n");
          done.push(u);
        }
      }
    }
    left = left.filter((u) => !done.includes(u));
    if (left.length) note(`chrome missed ${left.length} thread(s); trying ScrapeCreators`);
  }
  for (const u of left) {
    let d: RedditCommentsResp;
    try {
      d = await sc<RedditCommentsResp>("/v1/reddit/post/comments", { url: await fullLink(u) }, 3600);
    } catch (e) {
      p(`## ${u}\nOUTCOME: blocked (${flat(errText(e), 100)})\n`);
      continue;
    }
    const post = d.post ?? {};
    const cs = d.comments ?? [];
    const m = /\/r\/([^/]+)\//i.exec(u);
    const sub = String(post.subreddit ?? "").replace(/^r\//i, "");
    if (m && sub && m[1]!.toLowerCase() !== sub.toLowerCase()) {
      p(`## ${u}\nOUTCOME: no-results (the link names r/${m[1]} but the thread ID belongs to r/${sub})\n`);
      continue;
    }
    if (!post.title && !cs.length) {
      p(`## ${u}\nOUTCOME: blocked (empty response)\n`);
      continue;
    }
    p(`## ${post.title}\nr/${post.subreddit} | ${day(post.created_utc)} | score ${post.score} | ${post.num_comments} comments\n${u}`);
    if (post.selftext) p(flat(post.selftext, 2000) + "\n");
    for (const c of cs.slice(0, n)) {
      p(`- [${c.score}] ${c.author} (${day(c.created_utc)}): ${flat(c.body, 700)}`);
    }
    const more = d.more?.has_more;
    p(`(via scrapecreators; top-level comments only${more ? "; more exist" : ""})\n`);
  }
  return out.join("\n").replace(/\n+$/, "");
}

// ---------------- YouTube
function vid(u: string): string {
  const m = /(?:v=|youtu\.be\/|shorts\/)([\w-]{11})/.exec(u);
  return m ? "https://www.youtube.com/watch?v=" + m[1] : u;
}

export async function yt(args: string[]): Promise<string> {
  const { o, pos } = opts(args, ["when"]);
  const q = pos.join(" ");
  const when = o.when ?? "this_month";
  let vs: YtVideo[] = [];
  try {
    const d = await sc<YtSearchResp>("/v1/youtube/search", { query: q, uploadDate: when === "any" ? undefined : when }, 3600);
    vs = d.videos ?? [];
  } catch (e) {
    note(`scrapecreators failed (${flat(errText(e), 80)}); using yt-dlp`);
  }
  if (vs.length) {
    const lines = vs.map((v) => {
      const date = (v.publishedTime || v.publishedTimeText || "?").slice(0, 10);
      return `${date} | ${v.viewCountInt} views | ${v.channel?.title} | ${flat(v.title, 110)} | ${v.url}`;
    });
    lines.push("(via scrapecreators)");
    return lines.join("\n");
  }
  let stdout = "";
  if (Bun.which("yt-dlp")) {
    const r = await run(
      [
        "yt-dlp",
        "--flat-playlist",
        "--print",
        "%(upload_date)s | %(view_count)s views | %(channel)s | %(title)s | https://www.youtube.com/watch?v=%(id)s",
        "--",
        "ytsearch10:" + q,
      ],
      { proxy: true, timeout: 90 },
    );
    stdout = r.stdout;
  }
  return `${stdout.trim() || "OUTCOME: no-results"}\n(via yt-dlp; dates may be NA, no date filter)`;
}

/** Captions through yt-dlp. YouTube blocks this host often (HTTP 429), so this is a backup only. */
async function ytdlpCaptions(u: string): Promise<string> {
  if (!Bun.which("yt-dlp")) return "";
  const tmp = mkdtempSync(join(tmpdir(), "agent-search-yt-"));
  try {
    await run(
      [
        "yt-dlp",
        "--js-runtimes",
        "node",
        "--remote-components",
        "ejs:github",
        "--skip-download",
        "--ignore-no-formats-error",
        "--write-auto-subs",
        "--write-subs",
        "--sub-langs",
        "en",
        "--sub-format",
        "vtt",
        "-o",
        "%(id)s.%(ext)s",
        "--",
        u,
      ],
      { proxy: true, timeout: 45, cwd: tmp },
    );
    const out: string[] = [];
    const file = readdirSync(tmp)
      .filter((f) => f.endsWith(".vtt"))
      .sort()[0];
    if (file) {
      for (const raw of readFileSync(join(tmp, file), "utf8").split(/\r?\n/)) {
        const line = raw.replace(/<[^>]+>/g, "").trim();
        if (
          !line ||
          line.includes("-->") ||
          line.startsWith("WEBVTT") ||
          line.startsWith("Kind:") ||
          line.startsWith("Language:") ||
          (out.length && out[out.length - 1] === line)
        ) {
          continue;
        }
        out.push(line);
      }
    }
    return out.join(" ");
  } catch {
    return "";
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export async function transcript(args: string[]): Promise<string> {
  const u = vid(args[0] ?? "");
  try {
    const d = await sc<YtTranscriptResp>("/v1/youtube/video/transcript", { url: u }, 604800);
    const t = d.transcript_only_text || (d.transcript ?? []).map((x) => x.text ?? "").join(" ");
    if (t.length > 200) return `${t}\n\n(via scrapecreators, language ${d.language})`;
    note("scrapecreators returned no transcript; trying Tavily");
  } catch (e) {
    note(`scrapecreators failed (${flat(errText(e), 80)}); trying Tavily`);
  }
  let t = "";
  try {
    const d = await tavily<TavilyResp>("extract", { urls: [u], extract_depth: "advanced" }, 604800);
    // Keep only text that Tavily returned for this video. On 15 Dec 2026 this route once returned unrelated Reddit text.
    const key = u.split("v=").pop() ?? "";
    t = (d.results ?? []).filter((r) => (r.url ?? "").includes(key)).map((r) => r.raw_content ?? "").join("");
    const head = t.slice(0, 3000).toLowerCase();
    if (t && head.includes("reddit.com") && !head.includes("youtube")) {
      note("tavily returned text from another site; dropped");
      t = "";
    }
  } catch (e) {
    note(`tavily failed (${flat(errText(e), 80)})`);
  }
  if (t) return `${t}\n\n(via tavily; page text with the transcript inside)`;
  note("tavily returned no transcript; trying yt-dlp");
  t = await ytdlpCaptions(u);
  if (t.length > 200) return `${t}\n\n(via yt-dlp)`;
  return "OUTCOME: blocked (no transcript from ScrapeCreators, Tavily or yt-dlp)";
}

export async function ytcomments(args: string[]): Promise<string> {
  const { o, pos } = opts(args, ["max"]);
  const n = Number.parseInt(o.max ?? "30", 10);
  const u = vid(pos[0] ?? "");
  let cs: YtCommentSc[] = [];
  try {
    const d = await sc<YtCommentsResp>("/v1/youtube/video/comments", { url: u, order: "top" }, 3600);
    cs = d.comments ?? [];
  } catch (e) {
    note(`scrapecreators failed (${flat(errText(e), 80)}); using yt-dlp`);
  }
  if (cs.length) {
    const lines = cs.slice(0, n).map(
      (c) =>
        `- [${c.likes ?? c.engagement?.likes} likes] ${c.author?.name} (${(c.publishedTime || "?").slice(0, 10)}): ${flat(c.content, 500)}`,
    );
    lines.push("(via scrapecreators)");
    return lines.join("\n");
  }
  const tmp = mkdtempSync(join(tmpdir(), "agent-search-yt-"));
  try {
    if (Bun.which("yt-dlp")) {
      await run(
        [
          "yt-dlp",
          "--skip-download",
          "--ignore-no-formats-error",
          "--write-comments",
          "--extractor-args",
          `youtube:max_comments=${n},${n},0,0;comment_sort=top`,
          "-o",
          "%(id)s.%(ext)s",
          "--",
          u,
        ],
        { proxy: true, timeout: 150, cwd: tmp },
      );
    }
    let list: YtDlpComment[] = [];
    for (const f of readdirSync(tmp).filter((x) => x.endsWith(".info.json"))) {
      list = (JSON.parse(readFileSync(join(tmp, f), "utf8")) as YtDlpInfo).comments ?? [];
    }
    const cs2 = list.slice(0, n);
    if (!cs2.length) return "OUTCOME: blocked (no comments from ScrapeCreators or yt-dlp)";
    const lines = cs2.map(
      (c) => `- [${c.like_count} likes] ${c.author} (${day(c.timestamp)}): ${flat(c.text, 500)}`,
    );
    lines.push("(via yt-dlp)");
    return lines.join("\n");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------------- X
function snowflakeDay(u: string): string {
  const m = /\/status\/(\d+)/.exec(u);
  return m ? day(Number((BigInt(m[1]!) >> 22n) + 1288834974657n) / 1000) : "?";
}

export async function xfind(args: string[]): Promise<string> {
  const { o, pos } = opts(args, ["when"]);
  const q = pos.join(" ");
  const when = o.when ?? "month";
  const links: [string, string][] = [];
  let via = "tavily";
  try {
    const d = await tavily<TavilyResp>(
      "search",
      { query: q, include_domains: ["x.com"], time_range: when, max_results: 15 },
      3600,
    );
    for (const r of d.results ?? []) {
      if (r.url && r.url.includes("/status/")) links.push([r.url, flat(r.content, 200)]);
    }
  } catch (e) {
    note(`tavily failed (${flat(errText(e), 80)})`);
  }
  if (links.length < 3) {
    note("few results from Tavily; adding Google via ScrapeCreators");
    const g = ({ week: "last-week", month: "last-month", year: "last-year" } as Record<string, string>)[when];
    const before = new Set(links.map(([u]) => u));
    try {
      const d = await sc<GoogleScResp>("/v1/google/search", { query: q + " site:x.com", date_posted: g }, 3600);
      for (const r of d.results ?? []) {
        if (r.url && r.url.includes("/status/")) links.push([r.url, flat(r.description, 200)]);
      }
    } catch (e) {
      note(`scrapecreators top-up failed (${flat(errText(e), 80)})`);
    }
    if (links.some(([u]) => !before.has(u))) via = "tavily-and-google";
  }
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const [u, t] of links) {
    if (seen.has(u)) continue;
    seen.add(u);
    lines.push(`${snowflakeDay(u)} | ${t} | ${u}`);
  }
  lines.push(seen.size ? `(via ${via})` : "OUTCOME: no-results");
  return lines.join("\n");
}

export async function tweetOne(u: string): Promise<string> {
  const m = /\/status\/(\d+)/.exec(u);
  if (!m) return `## ${u}\nOUTCOME: not an X post link\n\n`;
  try {
    const d = await getJson<FxResp>("https://api.fxtwitter.com/status/" + m[1], { timeout: 20 });
    const t = d.tweet ?? {};
    if (t.text) {
      return (
        `## @${t.author?.screen_name} | ${t.created_at} | ${t.likes} likes | ${t.replies} replies | ${t.views} views\n` +
        `${t.text}\n${u}\n(via fxtwitter)\n\n`
      );
    }
  } catch (e) {
    note(`fxtwitter failed (${flat(errText(e), 60)}); trying ScrapeCreators`);
  }
  try {
    const d = await sc<ScTweetResp>("/v1/twitter/tweet", { url: u }, 3600);
    const l = d.legacy ?? {};
    const text = d.note_tweet?.note_tweet_results?.result?.text || l.full_text;
    return `## ${l.created_at} | ${l.favorite_count} likes | ${l.reply_count} replies\n${text}\n${u}\n(via scrapecreators)\n\n`;
  } catch (e) {
    return `## ${u}\nOUTCOME: blocked (${flat(errText(e), 100)})\n\n`;
  }
}

export async function tweet(args: string[]): Promise<string> {
  const chunks = await pool(args, 4, tweetOne);
  note("reply text needs the logged-in Chrome; no API route");
  return chunks.join("").replace(/\n+$/, "");
}

export async function google(args: string[]): Promise<string> {
  const { o, pos } = opts(args, ["when"]);
  const q = pos.join(" ");
  let err: unknown = null;
  try {
    const d = await sc<GoogleScResp>("/v1/google/search", { query: q, date_posted: o.when }, 3600);
    const rows = d.results ?? [];
    if (rows.length) {
      const lines = rows.map((r) => `${flat(r.title, 100)} | ${flat(r.description, 220)} | ${r.url}`);
      lines.push("(via scrapecreators)");
      return lines.join("\n");
    }
  } catch (e) {
    err = e;
    note(`scrapecreators failed (${flat(errText(e), 80)}); trying the web providers`);
  }
  // Backup: the web providers. They take the site as a filter, not as a word in the query.
  const when = ({ "last-week": "week", "last-month": "month", "last-year": "year" } as Record<string, string>)[o.when ?? ""];
  const site = /\bsite:(\S+)/.exec(q)?.[1];
  const words = q.replace(/\bsite:\S+\s*/g, "").trim() || q;
  let r = await webHits(words, { when, site, max: 10 });
  if (!r.hits.length && site) r = await webHits(words, { when, max: 10 });
  if (r.hits.length) return [...r.hits.map((h) => `${flat(h.title, 100)} | ${flat(h.text, 220)} | ${h.url}`), `(via ${r.via.join("-and-")})`].join("\n");
  const why = r.errors[0] ?? (err === null ? "" : errText(err));
  return why ? `OUTCOME: blocked (${flat(why, 140)})` : "OUTCOME: no-results";
}

// ---------------- Hacker News
export async function hn(args: string[]): Promise<string> {
  const { o, pos } = opts(args, ["when", "sort"]);
  const q = pos.join(" ");
  const path = o.sort === "date" ? "search_by_date" : "search";
  const params = new URLSearchParams({ query: q, tags: "story", hitsPerPage: "20" });
  const age = ({ week: 7 * 86400, month: 30 * 86400, year: 365 * 86400 } as Record<string, number>)[o.when ?? "month"];
  if (age) params.set("numericFilters", `created_at_i>${Math.floor(Date.now() / 1000 - age)}`);
  const d = await getJson<HnSearchResp>(`https://hn.algolia.com/api/v1/${path}?${params.toString()}`, { timeout: 30 });
  const hits = d.hits ?? [];
  if (!hits.length) return "OUTCOME: no-results";
  const lines = hits.map(
    (h) =>
      `${day(h.created_at_i)} | ${h.points} pts | ${h.num_comments} comments | ${flat(h.title, 110)} | https://news.ycombinator.com/item?id=${h.objectID} | ${h.url ?? ""}`,
  );
  lines.push("(via hn-algolia)");
  return lines.join("\n");
}

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", hellip: "…", mdash: "—", ndash: "–",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
};

function unescapeHtml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, code: string) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1));
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
    }
    return ENTITIES[code.toLowerCase()] ?? all;
  });
}

function hnText(s: unknown, n: number): string {
  return flat(unescapeHtml(String(s ?? "").replace(/<[^>]+>/g, " ")), n);
}

interface HnTreeNode {
  title?: string;
  created_at_i?: number;
  points?: number;
  author?: string;
  text?: string;
  children: HnTreeChild[];
}

/**
 * Story, the first n ranked comments and 2 replies each, from the official HN API (one small request per item).
 * The Algolia item call sends the whole tree; a big thread took 17 to 80 s there.
 */
async function hnTree(i: string, n: number): Promise<HnTreeNode> {
  const item = async (k: number): Promise<HnItem> =>
    (await getJson<HnItem | null>(`https://hacker-news.firebaseio.com/v0/item/${k}.json`, { timeout: 15 })) ?? {};
  const alive = (c: HnItem) => Boolean(c.text) && !c.deleted && !c.dead;
  const d = await item(Number(i));
  if (!d.id) throw new Error("no such item");
  const first = await pool((d.kids ?? []).slice(0, n + 10), 8, item);
  const top = first.filter(alive).slice(0, n);
  const sub = await pool(
    top.flatMap((c) => (c.kids ?? []).slice(0, 2)),
    8,
    item,
  );
  const kid = (c: HnItem): HnTreeChild => ({
    author: c.by,
    created_at_i: c.time,
    text: c.text,
    children: sub.filter((r) => r.parent === c.id && alive(r)).map(kid),
  });
  return {
    title: d.title,
    created_at_i: d.time,
    points: d.score,
    author: d.by,
    text: d.text,
    children: top.map(kid),
  };
}

export async function hnthread(args: string[]): Promise<string> {
  const { o, pos: ids } = opts(args, ["max"]);
  const n = Number.parseInt(o.max ?? "30", 10);
  const one = async (raw: string): Promise<string> => {
    const m = /id=(\d+)/.exec(raw) ?? /^(\d+)$/.exec(raw);
    const i = m ? m[1]! : raw;
    let via = "hn-api; comments in the order of the HN page";
    let d: Partial<HnTreeNode>;
    try {
      d = await hnTree(i, n);
    } catch {
      via = "hn-algolia";
      try {
        d = await getJson<HnTreeNode>(`https://hn.algolia.com/api/v1/items/${i}`, { timeout: 30 });
      } catch (e) {
        return `## ${i}\nOUTCOME: blocked (${flat(errText(e), 120)})\n\n`;
      }
    }
    const out: string[] = [`## ${d.title || `item ${i}`}`];
    out.push(
      `${day(d.created_at_i)} | ${d.points} pts | by ${d.author || "?"} | https://news.ycombinator.com/item?id=${i}`,
    );
    const t = hnText(d.text, 2000);
    if (t) out.push(t);
    let shown = 0;
    for (const c of d.children ?? []) {
      if (shown >= n) break;
      const ct = hnText(c.text, 700);
      const rec = c as HnTreeChild & { deleted?: boolean };
      if (!ct || rec.deleted) continue;
      out.push(`- ${c.author || "?"} (${day(c.created_at_i)}): ${ct}`);
      shown++;
      for (const r of (c.children ?? []).slice(0, 2)) {
        const rt = hnText(r.text, 700);
        if (rt && !(r as HnTreeChild & { deleted?: boolean }).deleted) {
          out.push(`  - ${r.author || "?"} (${day(r.created_at_i)}): ${rt}`);
        }
      }
    }
    out.push(`(via ${via})`);
    return out.join("\n") + "\n";
  };
  const chunks = await pool(ids, 4, one);
  return chunks.join("").replace(/\n+$/, "");
}

// ---------------- Google Maps
export async function maps(args: string[]): Promise<string> {
  const q = args.join(" ");
  if (!chromeReady()) return 'OUTCOME: blocked (needs a logged-in Chrome; set "chrome" in the config)';
  try {
    const out = (await mapsSearch(q)).trim();
    if (!out) return "OUTCOME: blocked (maps returned nothing)";
    return out.includes("OUTCOME:") ? out : out + "\n(via chrome)";
  } catch (e) {
    const msg = errText(e);
    if (/timed out/.test(msg)) return "OUTCOME: blocked (maps timed out after 60 s)";
    return `OUTCOME: blocked (maps failed: ${flat(msg, 100)})`;
  }
}

// ---------------- Links
type LinkState = "live" | "dead" | "unverified";

/** Return [state, detail]. live: the page exists. dead: it does not. unverified: the site blocks the check. */
async function checkLink(u: string): Promise<[LinkState, string]> {
  try {
    if (/(youtube\.com|youtu\.be)\//.test(u)) {
      try {
        const t = await getJson<OembedResp>(
          "https://www.youtube.com/oembed?format=json&url=" + encodeURIComponent(u),
          { timeout: 15 },
        );
        return ["live", flat(t.title, 70)];
      } catch (e) {
        if (e instanceof HttpError) {
          return [400, 404].includes(e.status) ? ["dead", "no such video"] : ["live", `HTTP ${e.status} from oembed`];
        }
        throw e;
      }
    }
    const mx = /(?:x|twitter)\.com\/[^/]+\/status\/(\d+)/.exec(u);
    if (mx) {
      const d = await getJson<FxResp>("https://api.fxtwitter.com/status/" + mx[1], { timeout: 15 });
      const t = d.tweet ?? {};
      return t.text ? ["live", flat(t.text, 70)] : ["dead", "no post text"];
    }
    const mr = /reddit\.com\/.*comments\/([a-z0-9]+)/.exec(u);
    if (mr) {
      const why = "no free check for this thread; keep it only if agent-search returned it";
      let d: ArcticPost[];
      try {
        const r = await getJson<{ data?: ArcticPost[] }>(
          "https://arctic-shift.photon-reddit.com/api/posts/ids?ids=" + mr[1],
          { timeout: 15 },
        );
        d = r.data ?? [];
      } catch {
        return ["unverified", why];
      }
      return d.length ? ["live", flat(d[0]?.title, 70)] : ["unverified", why];
    }
    const r = await fetch(u, {
      headers: { "user-agent": UA, accept: "text/html,*/*" },
      signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) {
      if ([404, 410].includes(r.status)) return ["dead", `HTTP ${r.status}`];
      return ["unverified", `HTTP ${r.status} (the site blocks the check)`];
    }
    const body = (await r.text()).slice(0, 20000);
    const t = /<title[^>]*>(.*?)<\/title>/is.exec(body);
    return ["live", `HTTP ${r.status} ${t ? flat(t[1], 60) : ""}`];
  } catch (e) {
    if (e instanceof HttpError) {
      if ([404, 410].includes(e.status)) return ["dead", `HTTP ${e.status}`];
      return ["unverified", `HTTP ${e.status} (the site blocks the check)`];
    }
    const msg = errText(e);
    return /Name or service not known|nodename|ENOTFOUND/.test(msg) ? ["dead", flat(msg, 70)] : ["unverified", flat(msg, 70)];
  }
}

export async function links(args: string[]): Promise<string> {
  const text =
    args.length === 0 || (args.length === 1 && args[0] === "-") ? await Bun.stdin.text() : args.join(" ");
  const urls: string[] = [];
  for (const found of text.match(/https?:\/\/[^\s)>\]"'|`]+/g) ?? []) {
    const u = found.replace(/[.,;:]+$/, "");
    if (!urls.includes(u)) urls.push(u);
  }
  if (!urls.length) return "OUTCOME: no-results (no links found)";
  const res = await pool(urls.slice(0, 80), 8, checkLink);
  const n: Record<LinkState, number> = { live: 0, dead: 0, unverified: 0 };
  const lines: string[] = [];
  for (const [i, [state, detail]] of res.entries()) {
    n[state]++;
    lines.push(`${state} | ${urls[i]} | ${detail}`);
  }
  lines.push(`${n.live} live, ${n.dead} dead, ${n.unverified} unverified. Remove or replace each dead link before you answer.`);
  if (n.dead) lines.push("OUTCOME: dead-links");
  return lines.join("\n");
}

// ---------------- Credits
export async function credits(_args: string[]): Promise<string> {
  const lines: string[] = [];
  let total = 0;
  for (const name of keyNames("scrapecreators")) {
    const short = name.split(":").slice(1).join(":");
    try {
      const d = await paid<{ creditCount: number }>(
        "scrapecreators",
        "https://api.scrapecreators.com/v1/credit-balance",
        { only: name, free: true },
      );
      const n = d.creditCount;
      keyOut("scrapecreators", short, n <= 0);
      total += n;
      lines.push(`${short}: ${n}`);
    } catch (e) {
      lines.push(`${short}: OUTCOME: error (${flat(errText(e), 120)})`);
    }
  }
  lines.push(`total: ${total}`);
  return lines.join("\n");
}
