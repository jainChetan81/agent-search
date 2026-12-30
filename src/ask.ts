// `ask`: agent search. One question in, one answer with sources out.
// A fixed plan keeps the cost known: 3 model calls, a few searches, a few page reads.
import { config, errText, flat, opts, paid, pool, run } from "./core.ts";
import { read, web } from "./web.ts";
import { hn, reddit, xfind, yt } from "./social.ts";

interface Chat {
  choices?: { message?: { content?: string } }[];
}

async function llm(system: string, user: string): Promise<string> {
  if (!config.llm) throw new Error('ask needs a model; set "llm" in the config (any OpenAI-compatible endpoint)');
  const body = { model: config.llm.model, messages: [{ role: "system", content: system }, { role: "user", content: user }], temperature: 0.2, stream: false };
  const d = await paid<Chat>("llm", `${config.llm.url.replace(/\/$/, "")}/chat/completions`, { body, timeout: 180 });
  const text = d.choices?.[0]?.message?.content;
  if (!text) throw new Error("the model returned no text");
  return text;
}

/** The first JSON object in a model answer. Models often put text or a code fence around it. */
function jsonIn<T>(text: string): T | null {
  const from = text.indexOf("{");
  const to = text.lastIndexOf("}");
  if (from < 0 || to <= from) return null;
  try {
    return JSON.parse(text.slice(from, to + 1)) as T;
  } catch {
    return null;
  }
}

/** `github WORDS [--type repos|issues|code]`: GitHub search through the `gh` CLI and its login. */
export async function github(args: string[]): Promise<string> {
  const { o, pos } = opts(args, ["type"]);
  const type = o.type ?? "repos";
  const fields = { repos: "fullName,description,stargazersCount,updatedAt,url", issues: "title,url,updatedAt,commentsCount,state", code: "path,repository,url" }[type];
  if (!fields) return "OUTCOME: error (use --type repos, issues or code)";
  if (!Bun.which("gh")) return "OUTCOME: blocked (the gh CLI is not installed)";
  const r = await run(["gh", "search", type, pos.join(" "), "--limit", "10", "--json", fields], { timeout: 30 });
  if (r.code !== 0) return `OUTCOME: blocked (${flat(r.stderr, 160)})`;
  const rows = JSON.parse(r.stdout) as { fullName?: string; description?: string; stargazersCount?: number; updatedAt?: string; url: string; title?: string; commentsCount?: number; state?: string; path?: string; repository?: { nameWithOwner?: string } }[];
  if (!rows.length) return "OUTCOME: no-results";
  const lines = rows.map((x) => {
    if (type === "repos") return `${(x.updatedAt ?? "").slice(0, 10)} | ${x.stargazersCount} stars | ${x.fullName} | ${flat(x.description, 140)} | ${x.url}`;
    if (type === "issues") return `${(x.updatedAt ?? "").slice(0, 10)} | ${x.state} | ${x.commentsCount} comments | ${flat(x.title, 120)} | ${x.url}`;
    return `${x.repository?.nameWithOwner} | ${x.path} | ${x.url}`;
  });
  return [...lines, "(via github)"].join("\n");
}

const SOURCES: Record<string, (args: string[]) => Promise<string>> = { web, reddit, hn, youtube: yt, x: xfind, github };

interface Plan {
  queries?: { source?: string; q?: string }[];
}

export async function ask(args: string[]): Promise<string> {
  const { o, pos } = opts(args, ["depth"]);
  const question = pos.join(" ");
  const deep = o.depth === "deep";
  const maxQueries = deep ? 6 : 4;
  const maxReads = deep ? 6 : 3;
  const today = new Date().toISOString().slice(0, 10);

  const plan = jsonIn<Plan>(
    await llm(
      `You plan searches for a research question. Today is ${today}. Reply with JSON only: {"queries":[{"source":"web","q":"..."}]}.
Sources: web (articles, docs, news, official pages), reddit (user experience, opinions), hn (tech and tools), youtube (videos, reviews), x (tech news from this month), github (repos and tools).
Use at most ${maxQueries} queries. Always include one web query. Add another source only when it fits the question. Keep each query short, 2 to 6 words. Use different wordings, not repeats.`,
      question,
    ),
  );
  const queries = (plan?.queries ?? []).filter((x): x is { source: string; q: string } => Boolean(x.q && x.source && SOURCES[x.source])).slice(0, maxQueries);
  if (!queries.length) queries.push({ source: "web", q: question });

  const found = await pool(queries, 4, async (x) => {
    try {
      return await SOURCES[x.source]!([x.q]);
    } catch (e) {
      return `OUTCOME: error (${flat(errText(e), 120)})`;
    }
  });
  const results = queries.map((x, i) => `### ${x.source}: ${x.q}\n${found[i]}`).join("\n\n");

  const picked = jsonIn<{ read?: string[] }>(
    await llm(
      `Pick the pages to read in full for this question. Reply with JSON only: {"read":["https://..."]}. Pick at most ${maxReads} links from the search results. Prefer official and primary sources, recent dates, and threads with many comments. Use only links that appear in the results.`,
      `Question: ${question}\n\nSearch results:\n${results.slice(0, 24000)}`,
    ),
  );
  const links = (picked?.read ?? []).filter((u) => typeof u === "string" && results.includes(u)).slice(0, maxReads);
  const pages = links.length ? await read([...links, "--max", "7000"]) : "";

  const answer = await llm(
    `You answer a research question from search results and page texts. Today is ${today}.
Rules: Start with the direct answer in 1 to 3 sentences. Then short bullets with the findings. Each claim carries its link and the date of the source (YYYY-MM-DD) when one is known. Mark a claim with one source as "single source". Show conflicts side by side. Use only facts from the material; if the material does not answer the question, say so. Never invent a link. End with a line "Not read:" that names sources that failed, or "Not read: none". Plain words, short sentences, no filler.`,
    `Question: ${question}\n\nSearch results:\n${results.slice(0, 20000)}\n\nPages read in full:\n${pages.slice(0, 40000)}`,
  );

  const outcome = (text: string) => /OUTCOME: ([a-z-]+)/.exec(text)?.[1] ?? "ok";
  const coverage = [
    ...queries.map((x, i) => `search | ${x.source} | ${x.q} | ${outcome(found[i]!)}`),
    ...links.map((u) => `read | ${u} | ${pages.includes(`${u}\nOUTCOME:`) ? "blocked" : "ok"}`),
  ];
  return `${answer.trim()}\n\n--- coverage ---\n${coverage.join("\n")}\n(via ask)`;
}
