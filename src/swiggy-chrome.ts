// Swiggy Food through Chrome. Read-only. (Swiggy closed its MCP to self-hosted clients on 24 Dec 2026.)
// It calls the dish search of swiggy.com inside a Chrome tab, with the location from `config.home`.
import { withTab } from "./chrome.ts";
import { config, flat } from "./core.ts";
import type { Row } from "./shop.ts";

interface DishSearch {
  data?: { cards?: { groupedCard?: { cardGroupMap?: { DISH?: { cards?: { card?: { card?: DishGroup } }[] } } } }[] };
}
interface DishGroup {
  restaurant?: { info?: { id?: string; name?: string; avgRatingString?: string; sla?: { slaString?: string } } };
  dishes?: { info?: { id?: string; name?: string; price?: number; defaultPrice?: number; inStock?: number } }[];
}

/** Dishes near `config.home` for a query, with the restaurant and item IDs. Throws when swiggy.com blocks the call. */
export async function swiggyChrome(q: string): Promise<Row[]> {
  if (!config.home) throw new Error('Swiggy in Chrome needs the delivery location; set "home" in the config');
  const api = `https://www.swiggy.com/dapi/restaurants/search/v3?lat=${config.home.lat}&lng=${config.home.lon}&str=${encodeURIComponent(q)}&submitAction=ENTER&selectedPLTab=DISH`;
  const text = await withTab(
    "https://www.swiggy.com/",
    async (js) => {
      for (let i = 0; i < 30 && (await js("location.hostname.endsWith('swiggy.com') && document.readyState")) !== "complete"; i++) await Bun.sleep(300);
      return js(`(async () => { const r = await fetch(${JSON.stringify(api)}, { credentials: 'include' }); return r.ok ? await r.text() : 'HTTP ' + r.status; })()`);
    },
    40,
  );
  if (typeof text !== "string" || text.startsWith("HTTP ")) throw new Error(`swiggy.com answered ${flat(text, 40)}`);
  const d = JSON.parse(text) as DishSearch;
  const groups = (d.data?.cards ?? []).flatMap((c) => c.groupedCard?.cardGroupMap?.DISH?.cards ?? []).map((c) => c.card?.card);
  // Prices are in paise.
  return groups.flatMap((g) =>
    (g?.dishes ?? [])
      .filter((x) => x.info?.inStock !== 0)
      .map((x) => ({
        app: "Swiggy",
        price: (x.info?.price ?? x.info?.defaultPrice ?? 0) / 100,
        cells: [`${g?.restaurant?.info?.avgRatingString ?? "-"}★`, (g?.restaurant?.info?.sla?.slaString ?? "").toLowerCase(), x.info?.name ?? "", g?.restaurant?.info?.name ?? "", `res ${g?.restaurant?.info?.id} item ${x.info?.id}`],
      })),
  );
}
