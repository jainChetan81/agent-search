// Zomato through Chrome, the backup when the Zomato MCP tools fail. Read-only.
// It reads the public dish page of one delivery area, so it needs no Zomato login and no saved address.
// The page lists restaurants that serve the dish. It has no dish prices: a row has price 0 and the cost for one person as text.
import { withTab } from "./chrome.ts";
import { config, flat } from "./core.ts";
import type { Row } from "./shop.ts";

interface Card {
  href: string;
  lines: string[];
}

/** One entry for each restaurant card: the link and the text lines of the card (offer, name, rating, cuisines, cost, time). */
const CARDS = `(() => {
  const seen = new Set(), out = [];
  for (const a of document.querySelectorAll('a[href*="/order"]')) {
    const href = (a.getAttribute('href') || '').split('?')[0];
    const lines = ((a.closest('div') || a).innerText || '').split('\\n').map((s) => s.trim()).filter(Boolean);
    if (!href || seen.has(href) || lines.length < 3) continue;
    seen.add(href);
    out.push({ href, lines });
  }
  return JSON.stringify(out);
})()`;

/** Restaurants near `config.food.zomatoArea` that serve the dish. Throws when the area is not set or the page has no restaurants. */
export async function zomatoChrome(q: string): Promise<Row[]> {
  const area = config.food?.zomatoArea;
  if (!area) throw new Error('Zomato in Chrome needs the delivery area; set food.zomatoArea in the config, for example "bangalore/delivery-in-indiranagar"');
  const slug = q.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const cards = await withTab(
    `https://www.zomato.com/${area}/dish-${slug}`,
    async (js) => {
      let found: Card[] = [];
      let last = -1;
      for (let i = 0; i < 10; i++) {
        await Bun.sleep(1500);
        found = JSON.parse(String(await js(CARDS))) as Card[];
        if (found.length && found.length === last) break;
        last = found.length;
      }
      return found;
    },
    40,
  );
  if (!cards.length) throw new Error("zomato.com showed no restaurants (login wall, block, or no match for this dish)");
  return cards.map((c) => {
    const at = c.lines.findIndex((l) => /^\d(\.\d)?$/.test(l));
    const time = c.lines.find((l) => /\bmin\b/.test(l)) ?? "";
    const cost = c.lines.find((l) => /for one|for two/.test(l)) ?? "";
    const name = at > 0 ? c.lines[at - 1]! : c.lines[0]!;
    const cuisines = at >= 0 ? (c.lines[at + 1] ?? "") : "";
    return { app: "Zomato", price: 0, cells: [`${at >= 0 ? c.lines[at] : "-"}★`, time, flat(`${cost}; ${cuisines}`, 44), flat(name, 28), `https://www.zomato.com${c.href}`] };
  });
}
