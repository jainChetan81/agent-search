// The credit rules of paid(): keep answers, rotate keys, stop at the month budget. A mock server stands in for the provider.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "agent-search-test-"));
const calls: string[] = [];
const server = Bun.serve({
  port: 0,
  fetch(req) {
    const key = req.headers.get("authorization") ?? "";
    calls.push(key);
    if (key === "Bearer dead") return Response.json({ error: "bad key" }, { status: 401 });
    if (key === "Bearer empty") return Response.json({ error: "usage limit" }, { status: 432 });
    return Response.json({ results: [new URL(req.url).pathname], usage: { credits: 2 } });
  },
});
const url = (path: string) => `http://localhost:${server.port}${path}`;

beforeAll(() => {
  writeFileSync(join(dir, "config.json"), JSON.stringify({ keys: { tavily: ["env:T_DEAD", "env:T_EMPTY", "env:T_GOOD"] }, budget: { tavily: 4 } }));
  Object.assign(process.env, { AGENT_SEARCH_CONFIG: join(dir, "config.json"), AGENT_SEARCH_STATE: join(dir, "state"), AGENT_SEARCH_CACHE: join(dir, "cache"), T_DEAD: "dead", T_EMPTY: "empty", T_GOOD: "good" });
});
afterAll(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

test("paid: rotates keys, keeps answers, skips a key with no credits, stops at the budget", async () => {
  const { paid, keyOut, monthSpend } = await import("../src/core.ts");
  type Answer = { results: string[] };

  // A dead key (401) and a key with no credits (432) are passed; the third key answers.
  expect((await paid<Answer>("tavily", url("/a"), { ttl: 60 })).results).toEqual(["/a"]);
  expect(calls).toEqual(["Bearer dead", "Bearer empty", "Bearer good"]);
  expect(keyOut("tavily", "T_EMPTY")).toBe(true);
  expect(keyOut("tavily", "T_DEAD")).toBe(false);

  // The same call again comes from the cache: no request, no cost.
  await paid<Answer>("tavily", url("/a"), { ttl: 60 });
  expect(calls.length).toBe(3);

  // The next new call skips the key marked "no credits".
  await paid<Answer>("tavily", url("/b"), { ttl: 60 });
  expect(calls.slice(3)).toEqual(["Bearer dead", "Bearer good"]);
  expect(monthSpend().get("tavily:T_GOOD")).toBe(4);

  // The good key reached its budget of 4 credits: the call fails before any request to it.
  await expect(paid<Answer>("tavily", url("/c"), { ttl: 60 })).rejects.toThrow(/budget/);
  expect(calls.slice(5)).toEqual(["Bearer dead"]);
});
