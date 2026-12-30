// Chrome DevTools helpers: read Reddit and Google Maps through a logged-in Chrome over CDP.
// Replaces browser-harness, reddit-vps and maps-vps. Read-only: opens one background tab and closes it.
import { config } from "./core.ts";

/** Chrome routes work when the config names a Chrome address and neither opt-out variable is set. */
export function chromeReady(): boolean {
  return Boolean(config.chrome) && !process.env.AGENT_SEARCH_NO_CHROME && !process.env.SOCIAL_NO_VPS;
}

interface CdpMessage {
  id?: number;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

interface Pending {
  resolve: (r: Record<string, unknown>) => void;
  reject: (e: Error) => void;
}

/**
 * Open one background tab at `url`, give `fn` a function that evaluates JS in that tab,
 * and always close the tab and the socket. `limitSec` caps the whole call.
 * `foreground` opens the tab in front: some sites (Instamart) render nothing in a background tab.
 * The in-page scripts return the tab's value; a CDP error or a page exception throws.
 */
export async function withTab<T>(
  url: string,
  fn: (js: (expression: string) => Promise<unknown>) => Promise<T>,
  limitSec = 120,
  foreground = false,
): Promise<T> {
  if (!config.chrome) throw new Error('needs a logged-in Chrome; set "chrome" in the config');
  const deadline = Date.now() + limitSec * 1000;
  const remaining = () => deadline - Date.now();
  const guard = <U>(p: Promise<U>, what: string, ms = remaining()): Promise<U> => {
    if (ms <= 0) return Promise.reject(new Error(`timed out after ${limitSec} s (${what})`));
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      p.finally(() => clearTimeout(timer)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${limitSec} s (${what})`)), ms);
      }),
    ]);
  };

  const version = await guard(
    (async () => {
      const r = await fetch(config.chrome + "/json/version");
      if (!r.ok) throw new Error(`Chrome version check failed: HTTP ${r.status}`);
      return (await r.json()) as { webSocketDebuggerUrl?: string };
    })(),
    "connecting to Chrome",
  );
  if (!version.webSocketDebuggerUrl) throw new Error("Chrome returned no webSocketDebuggerUrl");

  const ws = new WebSocket(version.webSocketDebuggerUrl);
  const pending = new Map<number, Pending>();
  let nextId = 1;
  await guard(
    new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("Chrome WebSocket failed")), { once: true });
    }),
    "connecting to Chrome",
  );
  ws.addEventListener("message", (ev) => {
    let m: CdpMessage;
    try {
      m = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data)) as CdpMessage;
    } catch {
      return;
    }
    if (m.id === undefined) return;
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.error) p.reject(new Error(m.error.message ?? `CDP error ${m.error.code ?? ""}`));
    else p.resolve(m.result ?? {});
  });
  ws.addEventListener("close", () => {
    for (const p of pending.values()) p.reject(new Error("Chrome connection closed"));
    pending.clear();
  });

  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });

  let targetId: string | undefined;
  try {
    const t = await guard(send("Target.createTarget", { url, background: !foreground }), "opening a tab");
    targetId = t.targetId as string;
    const a = await guard(send("Target.attachToTarget", { targetId, flatten: true }), "attaching to the tab");
    const sessionId = a.sessionId as string;
    const js = async (expression: string): Promise<unknown> => {
      const r = await guard(
        send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId),
        "evaluating in the tab",
      );
      if (r.exceptionDetails) {
        const d = r.exceptionDetails as { text?: string; exception?: { description?: string } };
        throw new Error(d.exception?.description ?? d.text ?? "page script failed");
      }
      return (r.result as { value?: unknown } | undefined)?.value;
    };
    return await fn(js);
  } finally {
    if (targetId && ws.readyState === WebSocket.OPEN) {
      try {
        await guard(send("Target.closeTarget", { targetId }), "closing the tab", 5000);
      } catch {}
    }
    try {
      ws.close();
    } catch {}
  }
}

type Js = (expression: string) => Promise<unknown>;

/** Wait until the JS number `expr` is above 0 and the same in 3 reads (0.15 s apart). Stop after `most` seconds. */
async function settle(js: Js, expr: string, most: number, floor = 0): Promise<unknown> {
  const t0 = Date.now();
  let last: unknown = null;
  let same = 0;
  while (Date.now() - t0 < most * 1000) {
    let v: unknown;
    try {
      v = await js(expr);
    } catch {
      v = null;
    }
    same = v && v === last ? same + 1 : 0;
    last = v;
    if (same >= 2 && Date.now() - t0 >= floor * 1000) break;
    await Bun.sleep(150);
  }
  return last;
}

/** Reddit search through the logged-in Chrome. Returns the printed lines. */
export async function redditSearch(words: string[], o: { t?: string; sub?: string }): Promise<string> {
  const q = encodeURIComponent(words.join(" ")).replace(/%20/g, "+");
  const base = o.sub
    ? `https://www.reddit.com/r/${o.sub}/search/?restrict_sr=1&`
    : "https://www.reddit.com/search/?";
  const url = `${base}q=${q}&sort=relevance&t=${o.t ?? "year"}`;
  return withTab(
    url,
    async (js) => {
      // Results show about 1 s after the tab opens (26 Dec 2026). The old fixed wait was 7 s.
      await settle(
        js,
        `document.readyState === 'loading' ? 0 : document.querySelectorAll('[data-testid="search-post-unit"] a[href*="/comments/"]').length`,
        7,
      );
      const out = await js(String.raw`JSON.stringify((()=>{const seen=new Set(),r=[];
          for(const a of document.querySelectorAll('a[href*="/comments/"]')){
            const h=a.getAttribute('href').split('?')[0]; const t=(a.getAttribute('aria-label')||a.innerText||'').trim().replace(/\s+/g,' ');
            if(seen.has(h)||!t) continue; seen.add(h);
            const u=a.closest('[data-testid="search-post-unit"]'), m=h.match(/^\/r\/([^\/]+)\//);
            const tm=u&&u.querySelector('time[datetime]'), nums=u?[...u.querySelectorAll('faceplate-number')].map(x=>x.getAttribute('number')):[];
            r.push([h,t.slice(0,140),tm?tm.getAttribute('datetime').slice(0,10):'',m?m[1]:'',nums.length==2?nums[0]:'',nums.length==2?nums[1]:'']);}
          return {len:document.body.innerText.length,rows:r.slice(0,25)}})())`);
      const d = JSON.parse(String(out)) as { len: number; rows: [string, string, string, string, string, string][] };
      const lines: string[] = [];
      if (!d.rows.length) {
        lines.push(`OUTCOME: blocked or no-results (page text ${d.len} chars). Check the Reddit login in the Chrome.`);
      }
      for (const [h, t, date, sub, pts, num] of d.rows) {
        if (date && sub && pts !== "") {
          lines.push(`${date} | r/${sub} | ${pts} pts | ${num} comments | ${t} | https://www.reddit.com${h}`);
        } else {
          lines.push(`https://www.reddit.com${h} | ${t}`);
        }
      }
      return lines.join("\n");
    },
    120,
  );
}

/** Thread text from the logged-in Chrome: up to 10 links, `max` top-level comments each. */
export async function redditRead(urls: string[], max: number): Promise<string> {
  const clean = (u: string) => {
    let s = (u.split("?")[0] ?? "").replace(/\/+$/, "");
    if (s.startsWith("/")) s = "https://www.reddit.com" + s;
    return s.replace("old.reddit.com", "www.reddit.com");
  };
  const list = urls.map(clean).slice(0, 10);
  const first = list[0];
  if (!first) throw new Error("no URLs to read");
  return withTab(
    first + ".json?limit=1",
    async (js) => {
      // The fetch below needs a loaded reddit.com page. It loads in under 1 s; the old fixed wait was 3 s.
      await settle(js, `location.hostname.endsWith('reddit.com') && document.readyState === 'complete' ? 1 : 0`, 10);
      const out = await js(String.raw`(async()=>{const urls=${JSON.stringify(list)}, n=${max};
          const one=async u=>{try{const b=await fetch(u+'.json?limit=200&sort=top',{credentials:'include'});
            if(!b.ok) return {url:u,error:'HTTP '+b.status};
            const t=await b.json(); const p=t[0].data.children[0].data;
            const cm=(c,d)=>c.kind!=='t1'?[]:[{d,s:c.data.score,a:c.data.author,b:(c.data.body||'').slice(0,700)},
              ...(d<2&&c.data.replies&&c.data.replies.data?c.data.replies.data.children.slice(0,3).flatMap(x=>cm(x,d+1)):[])];
            return {url:u,title:p.title,sub:p.subreddit,score:p.score,num:p.num_comments,date:new Date(p.created_utc*1000).toISOString().slice(0,10),
              text:(p.selftext||'').slice(0,2000),comments:t[1].data.children.slice(0,n).flatMap(c=>cm(c,0))};
          }catch(e){return {url:u,error:String(e).slice(0,120)}}};
          return JSON.stringify(await Promise.all(urls.map(one)))})()`);
      interface Thread {
        url: string;
        error?: string;
        title?: string;
        sub?: string;
        score?: number;
        num?: number;
        date?: string;
        text?: string;
        comments?: { d: number; s?: number; a?: string; b: string }[];
      }
      const lines: string[] = [];
      for (const t of JSON.parse(String(out)) as Thread[]) {
        if (t.error) {
          lines.push(`## ${t.url}`, `OUTCOME: blocked (${t.error})`, "");
          continue;
        }
        lines.push(`## ${t.title}`, `r/${t.sub} | ${t.date} | score ${t.score} | ${t.num} comments`, t.url, "");
        if (t.text) lines.push(t.text, "");
        for (const c of t.comments ?? []) {
          lines.push(`${"  ".repeat(c.d)}- [${c.s}] ${c.a}: ${c.b.replace(/\n/g, " ")}`);
        }
        lines.push("");
      }
      return lines.join("\n");
    },
    120,
  );
}

// ---------------- Google Maps
const PUA = /[\uE000-\uF8FF\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const PUA_ONE = /[\uE000-\uF8FF\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/;
const UI = new Set([
  "Ask Maps", "Saved", "Recents", "Get app", "Results", "Share", "See photos", "Overview", "Tickets",
  "Reviews", "About", "Directions", "Save", "Nearby", "Send to phone", "Order online", "Ad",
]);

function cleanMaps(s: string): string {
  return s.replace(PUA, "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
}

function isHours(s: string): boolean {
  return /^(?:open|closed|closes|closing|opens|24 hours)\b/i.test(s);
}

function quoted(s: string): string {
  if (!s || (s[0] !== '"' && s[0] !== "“")) return "";
  return s.replace(/^["“”]+|["“”]+$/g, "").trim();
}

function fmtPlace(name: string, rating: string, reviews: string, cat: string, review: string): string {
  let out = `${name || "?"} | ${rating} | ${reviews} reviews | ${cat || "?"}`;
  if (review) out += ` | "${review.slice(0, 180)}"`;
  return out;
}

function parseList(lines: string[]): string[] {
  const rows: string[] = [];
  for (const [i, l] of lines.entries()) {
    const m = /^(\d(?:\.\d)?)\s*\(([\d,]+)\)$/.exec(l);
    if (!m) continue;
    let name = "";
    for (let j = i - 1; j > Math.max(-1, i - 6); j--) {
      const lj = lines[j] ?? "";
      if (!UI.has(lj) && /[A-Za-z\u00c0-\uffff]/.test(lj)) {
        name = lj;
        break;
      }
    }
    let cat = "";
    for (let k = i + 1; k < Math.min(lines.length, i + 4); k++) {
      const s = lines[k] ?? "";
      if (!isHours(s) && s.includes("·")) {
        cat = s;
        break;
      }
    }
    if (!cat) {
      for (let k = i + 1; k < Math.min(lines.length, i + 4); k++) {
        const s = lines[k] ?? "";
        if (!isHours(s) && !quoted(s) && !/^\d(?:\.\d)?\s*\(/.test(s)) {
          cat = s;
          break;
        }
      }
    }
    let review = "";
    for (let k = i + 1; k < Math.min(lines.length, i + 8); k++) {
      const s = lines[k] ?? "";
      if (/^\d(?:\.\d)?\s*\(/.test(s)) break;
      if (quoted(s).length > 2) {
        review = quoted(s);
        break;
      }
    }
    rows.push(fmtPlace(name, m[1] ?? "", m[2] ?? "", cat, review));
    if (rows.length >= 5) break;
  }
  return rows;
}

function hasSingleTop(lines: string[]): boolean {
  for (let i = 1; i < Math.min(lines.length - 1, 60); i++) {
    if (/^\d(?:\.\d)?$/.test(lines[i] ?? "") && /^\([\d,]+\)$/.test(lines[i + 1] ?? "")) return true;
  }
  return false;
}

function parseSingle(lines: string[]): string[] {
  for (let i = 1; i < Math.min(lines.length - 1, 60); i++) {
    const a = /^(\d(?:\.\d)?)$/.exec(lines[i] ?? "");
    const b = /^\(([\d,]+)\)$/.exec(lines[i + 1] ?? "");
    if (!a || !b) continue;
    let name = "";
    for (let j = i - 1; j > Math.max(-1, i - 12); j--) {
      const lj = lines[j] ?? "";
      if (!UI.has(lj) && /[A-Za-z]/.test(lj)) {
        name = lj;
        break;
      }
    }
    let cat = "";
    for (let j = i + 2; j < Math.min(lines.length, i + 14); j++) {
      const s = lines[j] ?? "";
      if (s.endsWith("·") && s.length > 1) {
        cat = s.replace(/·+$/, "").trim();
        break;
      }
    }
    let addr = "";
    for (let j = i + 2; j < Math.min(lines.length, i + 160); j++) {
      if (isHours(lines[j] ?? "")) {
        for (let k = j - 1; k > Math.max(-1, j - 5); k--) {
          if ((lines[k] ?? "").includes(",")) {
            addr = lines[k] ?? "";
            break;
          }
        }
        if (addr) break;
      }
    }
    let review = "";
    for (const s of lines.slice(i + 2, i + 200)) {
      if (quoted(s).length > 5) {
        review = quoted(s);
        break;
      }
    }
    const place = [cat, addr].filter(Boolean).join(" · ");
    return [fmtPlace(name, a[1] ?? "", b[1] ?? "", place, review)];
  }
  return [];
}

/** Google Maps search: up to 5 places with rating, review count, category and one review. */
export async function mapsSearch(query: string): Promise<string> {
  const url = "https://www.google.com/maps/search/" + encodeURIComponent(query);
  const text = await withTab(
    url,
    async (js) => {
      for (let i = 0; i < 30; i++) {
        try {
          if ((await js("document.readyState")) === "complete") break;
        } catch {}
        await Bun.sleep(500);
      }
      // Wait until a rating shows and the text stays the same for 0.9 s. The old fixed wait was 6 s; 6 s is still the limit.
      const rated = /\d(?:\.\d)?\s*\(\d[\d,]*\)/;
      const t0 = Date.now();
      let text = "";
      let same = 0;
      while (Date.now() - t0 < 6000 && same < 3) {
        await Bun.sleep(300);
        const next = String((await js("document.body.innerText")) ?? "");
        same = next.length === text.length && rated.test(next.replace(PUA, "")) ? same + 1 : 0;
        text = next;
      }
      return text;
    },
    60,
  );
  const lines = text.split(/\r\n|\r|\n/).map(cleanMaps).filter(Boolean);
  const rows = hasSingleTop(lines) ? parseSingle(lines) : parseList(lines);
  return rows.length ? rows.join("\n") : "OUTCOME: no-results";
}
