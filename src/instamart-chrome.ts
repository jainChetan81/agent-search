// Read Instamart search results through the logged-in Chrome. Foreground tab only: a background tab renders nothing.
import { withTab } from "./chrome.ts";
import { flat } from "./core.ts";
import type { Row } from "./shop.ts";

interface Card {
  href: string;
  name: string;
  size: string;
  price: number;
  stock: string;
}

/** Cards from the search grid: name from the image alt, current price from the first plain number. */
const EXTRACT = `(() => {
  const out = [];
  for (const a of document.querySelectorAll('a[data-testid="item-collection-card-full"]')) {
    const box = a.parentElement || a;
    const text = (box.innerText || '').trim();
    if (!text || !/\\d/.test(text)) continue;
    const lines = text.split(/\\n+/).map((s) => s.trim()).filter(Boolean);
    const img = a.querySelector('img[alt]');
    const qty = lines.find((s) => /^\\d+(\\.\\d+)?\\s*(g|gm|kg|ml|l|litre|liter|pc|pcs|piece|pack|unit|dozen|roll|bottle|jar|pouch|box|can|tube|bar)s?(\\s*x\\s*\\d+)?$/i.test(s)) || '';
    const nums = lines.filter((s) => /^(?:₹\\s*)?[\\d,]+(\\.\\d+)?$/.test(s)).map((s) => Number(s.replace(/[^\\d.]/g, '')));
    out.push({
      href: a.getAttribute('href') || '',
      name: img ? (img.getAttribute('alt') || '').trim() : '',
      size: qty,
      price: nums[0] ?? 0,
      stock: /sold\\s*out/i.test(text) ? 'sold out' : 'in stock',
    });
  }
  return out;
})()`;

/** HTTP status of the search API call in this tab, or 0 when it is not recorded. */
const SEARCH_STATUS = `(() => {
  const r = performance.getEntriesByType('resource').find((e) => e.name.includes('/api/instamart/search'));
  return r ? (r.responseStatus || 0) : 0;
})()`;

function slugName(href: string): string {
  return href.replace(/^.*\/p\//, "").replace(/-[A-Z0-9]{8,}$/, "").replace(/-/g, " ");
}

/** Instamart items for a query, read through the logged-in Chrome. Throws when the site blocks the read. */
export async function instamartChrome(q: string): Promise<Row[]> {
  const url = `https://instamart.in/search?query=${encodeURIComponent(q)}`;
  return withTab(
    url,
    async (js) => {
      let last = "";
      let cards: Card[] = [];
      // The site sits behind a bot check (AWS WAF). Its token is sometimes not ready on the first load, and the
      // search call then gets 403. A reload a few seconds later often passes, so try the page up to 3 times.
      for (let load = 0; load < 3 && !cards.length; load++) {
        if (load) {
          await Bun.sleep(3000);
          await js("location.reload()");
        }
        for (let i = 0; i < 8; i++) {
          await Bun.sleep(1500);
          const text = String(await js("document.body.innerText"));
          cards = (await js(EXTRACT)) as Card[];
          if (text.length > 0 && text === last && (cards.length > 0 || /something went wrong/i.test(text))) break;
          if (!cards.length && Number(await js(SEARCH_STATUS)) === 403) break;
          last = text;
        }
      }
      const rows: Row[] = [];
      const seen = new Set<string>();
      for (const c of cards) {
        if (!c.href || seen.has(c.href)) continue;
        seen.add(c.href);
        const name = flat(c.name || slugName(c.href), 120);
        rows.push({ app: "Instamart", price: c.price, cells: [flat(c.size, 30), name, c.stock, ""] });
      }
      if (rows.length > 0) return rows;
      if (Number(await js(SEARCH_STATUS)) === 403) throw new Error("instamart.in blocked the search (HTTP 403)");
      throw new Error(`instamart.in returned no items (${flat(last, 120) || "empty page"})`);
    },
    45,
    true,
  );
}
