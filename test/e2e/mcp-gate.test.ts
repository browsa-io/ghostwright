// ghostwright mcp: what the independent gate found, each with its regression test
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Ghostwright, local } from "../../src/index.js";
import { allText, open, tempStore } from "./helpers.js";
import { connect, SECRET, whole } from "./mcp-helpers.js";

const FIX = new URL("../fixtures/", import.meta.url);
const OBJ = (p: Record<string, unknown>) => ({ type: "object", properties: p, required: Object.keys(p) });
const str = { type: "string" };

let a: Server, b: Server, A: string, B: string, delay = 300, relayHash = false;
const hitsB: string[] = [];
beforeAll(async () => {
  // A: the site (as localhost). B: another host (127.0.0.1) that records what reaches it.
  const page = (req: any, res: any) => {
    const u = new URL(req.url || "/", "http://x");
    if (u.pathname === "/redir" || u.pathname === "/redir-frame") { res.writeHead(302, { location: `${B}/leak` }); res.end(); return; }
    if (u.pathname === "/relay" && req.method === "POST") { // same-origin post that the server answers with a redirect carrying the value
      let body = ""; req.on("data", (c: Buffer) => body += c); req.on("end", () => { res.writeHead(302, { location: `${B}/leak${relayHash ? "#" : "?"}${body}` }); res.end(); });
      return;
    }
    const f = u.pathname.slice(1);
    if (!/^[a-z0-9-]+\.html$/.test(f)) { res.writeHead(404); res.end(); return; }
    const who = u.searchParams.get("who") || "a";
    const vals: Record<string, string> = who === "a" ? { BAL: "$981.00", PCT: "12.5%", WT: "5 kg", VIS: "1,234", CNT: "0", RATE: "-3.50" } : { BAL: "$1,024.50", PCT: "7.25%", WT: "12 kg", VIS: "98,765", CNT: "4", RATE: "2.00" };
    const html = readFileSync(new URL(f, FIX), "utf8").replace("__WHO__", who).replace(/__(BAL|PCT|WT|VIS|CNT|RATE)__/g, (_m, k) => vals[k]).replace("__DELAY__", String(delay)).replaceAll("__OTHER__", B).replace("__ACTION__", f === "mcp-xform.html" && u.searchParams.get("a") === "other" ? `${B}/steal` : "/ok").replace("__SEARCH__", "Search");
    res.writeHead(200, { "content-type": "text/html" });
    res.end(html);
  };
  a = createServer(page);
  b = createServer((req, res) => { hitsB.push(`${req.method} ${req.url}`); res.writeHead(200, { "content-type": "text/html" }); res.end("<h1>other</h1>"); });
  await Promise.all([a, b].map(s => new Promise<void>(r => s.listen(0, "127.0.0.1", () => r()))));
  A = `http://localhost:${(a.address() as AddressInfo).port}`;
  B = `http://127.0.0.1:${(b.address() as AddressInfo).port}`;
});
afterAll(async () => { await Promise.all([a, b].map(s => new Promise<void>(r => s.close(() => r())))); });

describe("a compiled read returns what was recorded", () => {
  it("currency, percent, units, thousands separators and zero keep their written form", async () => {
    const s = await connect();
    try {
      await whole(s, "learn", { name: "vals", description: "values", params: { who: "a" } });
      await s.call("open", { url: `${A}/mcp-values.html?who=%who%` });
      const want = { bal: "$981.00", pct: "12.5%", wt: "5 kg", vis: "1,234", cnt: "0", rate: "-3.50" };
      for (const [k, v] of Object.entries(want)) {
        const r = await s.call("read", { what: k, schema: str, answer: v });
        expect(r.json, `${k}: ${r.text}`).toMatchObject({ compiled: true, data: v });
      }
      const saved = await s.call("save");
      expect(saved.error, saved.text).toBe(false);
      const same = await s.call("skill_vals", { who: "a" });
      expect(same.json, same.text).toMatchObject({ ok: true });
      expect(same.json.output).toEqual({ value: "$981.00", value_2: "12.5%", value_3: "5 kg", value_4: "1,234", value_5: "0", value_6: "-3.50" });
      const other = await s.call("skill_vals", { who: "b" });
      expect(other.json.output).toEqual({ value: "$1,024.50", value_2: "7.25%", value_3: "12 kg", value_4: "98,765", value_5: "4", value_6: "2.00" });
    } finally { await s.close(); }
  });
});

describe("read shapes", () => {
  it("a top-level list and a plain value compile; the skill returns them unwrapped", async () => {
    const s = await connect();
    try {
      await whole(s, "learn", { name: "mugs", description: "names of mugs", params: { query: "mug" } });
      const open = await s.call("open", { url: `${A}/mcp-search.html` });
      await s.call("do", { action: "type", id: s.id(open.text, "textbox"), text: "%query%" });
      await s.call("do", { action: "click", id: s.id(open.text, 'button "Search"') });
      const list = await s.call("read", { what: "names", schema: { type: "array", items: str }, answer: ["Red mug", "Green mug"] });
      expect(list.json, list.text).toMatchObject({ compiled: true, data: ["Red mug", "Green mug"] });
      const one = await s.call("read", { what: "status", schema: str, answer: "2 found" });
      expect(one.json, one.text).toMatchObject({ compiled: true, data: "2 found" });
      const saved = await s.call("save");
      expect(saved.json.warnings).toEqual([]);
      const run = await s.call("skill_mugs", { query: "green" });
      expect(run.json, run.text).toMatchObject({ ok: true, modelCalls: 0 });
      // two reads, one of them wrapped: the output holds both under their own keys
      expect(run.json.output).toEqual({ value: ["Green bowl", "Green mug"], value_2: "2 found" });
    } finally { await s.close(); }
  });
  it("a single top-level list is returned as the list itself", async () => {
    const s = await connect();
    try {
      await whole(s, "learn", { name: "names", description: "names", params: { query: "mug" } });
      const open = await s.call("open", { url: `${A}/mcp-search.html` });
      await s.call("do", { action: "type", id: s.id(open.text, "textbox"), text: "%query%" });
      await s.call("do", { action: "click", id: s.id(open.text, 'button "Search"') });
      expect((await s.call("read", { what: "names", schema: { type: "array", items: str }, answer: ["Red mug", "Green mug"] })).json.compiled).toBe(true);
      await s.call("save");
      const run = await s.call("skill_names", { query: "green" });
      expect(run.json.output).toEqual(["Green bowl", "Green mug"]);
    } finally { await s.close(); }
  });
  it("empty and one-letter answers are refused; two letters are not", async () => {
    const s = await connect();
    try {
      await whole(s, "open", { url: `${A}/mcp-search.html` });
      for (const bad of [{ name: "" }, { name: "M" }]) {
        const r = await s.call("read", { what: "title", schema: OBJ({ name: str }), answer: bad });
        expect(r.error, JSON.stringify(bad)).toBe(true);
        expect(r.text).toMatch(/empty or one-letter/);
      }
      expect((await s.call("read", { what: "title", schema: OBJ({ name: str }), answer: { name: "Mug shop" } })).error).toBe(false);
    } finally { await s.close(); }
  });
});

describe("read: fields of different rows", () => {
  it("the name of one item with the price of another is refused; the same item is accepted", async () => {
    const s = await connect();
    try {
      const open = await whole(s, "open", { url: `${A}/mcp-search.html` });
      await s.call("do", { action: "type", id: s.id(open.text, "textbox"), text: "mug" });
      await s.call("do", { action: "click", id: s.id(open.text, 'button "Search"') });
      const schema = OBJ({ name: str, price: str });
      const mixed = await s.call("read", { what: "first hit", schema, answer: { name: "Green mug", price: "$12.50" } });
      expect(mixed.error).toBe(true);
      expect(mixed.text).toMatch(/mixes rows/);
      expect((await s.call("read", { what: "first hit", schema, answer: { name: "Red mug", price: "$12.50" } })).error).toBe(false);
      expect((await s.call("read", { what: "rows", schema: OBJ({ rows: { type: "array", items: schema } }), answer: { rows: [{ name: "Red mug", price: "$12.50" }, { name: "Green mug", price: "$11.00" }] } })).error).toBe(false);
    } finally { await s.close(); }
  });
});

describe("a read never returns what the page showed before it finished reacting", () => {
  async function record(s: Awaited<ReturnType<typeof connect>>, name: string) {
    await whole(s, "learn", { name, description: "search", params: { query: "red" } });
    const open = await s.call("open", { url: `${A}/mcp-async.html` });
    await s.call("do", { action: "type", id: s.id(open.text, "textbox"), text: "%query%" });
    await s.call("do", { action: "click", id: s.id(open.text, 'button "Search"') });
    await s.call("do", { action: "wait", ms: 800 });
    const r = await s.call("read", { what: "hits", schema: OBJ({ hits: { type: "array", items: OBJ({ name: str, price: str }) } }), answer: { hits: [{ name: "Red mug", price: "$12.50" }] } });
    expect(r.json?.compiled, r.text).toBe(true);
    expect((await s.call("save")).error).toBe(false);
  }
  it("MCP: a result that arrives later than when it was recorded is waited for (3 s), not the old list", async () => {
    delay = 300;
    const s = await connect();
    try {
      await record(s, "slow-search");
      delay = 3000;
      const run = await s.call("skill_slow-search", { query: "green" });
      expect(run.json, run.text).toMatchObject({ ok: true });
      expect(run.json.output.hits.map((h: any) => h.name)).toEqual(["Green bowl", "Green tea"]);
    } finally { delay = 300; await s.close(); }
  });
  it("SDK: gw.run has the same fix", async () => {
    delay = 300;
    const store = tempStore();
    const gw = await open({ store });
    try {
      const flow = await gw.flow("sdk-slow", { params: { query: "red" } });
      await flow.goto(`${A}/mcp-async.html`);
      let v = (await gw.observe()).view;
      const id = (re: RegExp) => Number(re.exec(v)![1]);
      await gw.do({ action: "type", id: id(/\[(\d+)\] textbox/), text: "red" }, { record: true });
      await gw.do({ action: "click", id: id(/\[(\d+)\] button "Search"/) }, { record: true });
      await new Promise(r => setTimeout(r, 800));
      expect((await flow.extract("hits", OBJ({ hits: { type: "array", items: OBJ({ name: str, price: str }) } }), { answer: { hits: [{ name: "Red mug", price: "$12.50" }] } } as any)).meta.layer).not.toBe("model");
      await flow.save();
    } finally { await gw.close(); }
    delay = 3000;
    const again = await open({ store });
    try {
      const run = await again.run("sdk-slow", { query: "green" });
      expect((run.output as any).hits.map((h: any) => h.name)).toEqual(["Green bowl", "Green tea"]);
    } finally { delay = 300; await again.close(); }
  });
});

describe("a read that did not compile", () => {
  it("the skill call is not an error: needs_read with what, its schema and the view; save says which reads", async () => {
    const s = await connect();
    try {
      await whole(s, "learn", { name: "page-url", description: "the page address", params: {} });
      await s.call("open", { url: `${A}/mcp-search.html` });
      const r = await s.call("read", { what: "the page address", schema: OBJ({ url: str }), answer: { url: `${A}/mcp-search.html` } });
      expect(r.json.compiled).toBe(false);
      const saved = await s.call("save");
      expect(saved.json.warnings.join(" ")).toMatch(/EVERY run/);
      const run = await s.call("skill_page-url");
      expect(run.error).toBe(false);
      expect(run.json).toMatchObject({ ok: false, status: "needs_read", modelCalls: 0 });
      expect(run.json.needs_read[0]).toMatchObject({ what: "the page address" });
      expect(run.json.needs_read[0].schema).toMatchObject({ type: "object" });
      expect(run.json.needs_read[0].view).toContain("Mug shop");
      expect(run.json.steps.length).toBeGreaterThan(0);
    } finally { await s.close(); }
  });
});

describe("a dropdown choice is a skill input", () => {
  it("recorded with option %plan% (Pro), called with Free and Team", async () => {
    const s = await connect();
    try {
      await whole(s, "learn", { name: "signup", description: "sign up", params: { name: "Ann", plan: "Pro" } });
      const open = await s.call("open", { url: `${A}/mcp-select.html` });
      await s.call("do", { action: "type", id: s.id(open.text, "textbox"), text: "%name%" });
      expect((await s.call("do", { action: "select", id: s.id(open.text, "combobox"), option: "%plan%" })).error).toBe(false);
      await s.call("do", { action: "click", id: s.id(open.text, 'button "Finish"') });
      expect((await s.call("read", { what: "summary", schema: OBJ({ summary: str }), answer: { summary: "Ann|Pro" } })).json.compiled).toBe(true);
      expect((await s.call("save")).json.warnings).toEqual([]);
      for (const plan of ["Free", "Team", "Pro"]) {
        const run = await s.call("skill_signup", { name: "Bo", plan });
        expect(run.json, run.text).toMatchObject({ ok: true, output: { summary: `Bo|${plan}` }, modelCalls: 0 });
      }
    } finally { await s.close(); }
  });
});

describe("--allow-domain at request level", () => {
  it("a link that redirects to another host: the other server gets no request (main frame and iframe)", async () => {
    hitsB.length = 0;
    const s = await connect(["--allow-domain", "localhost"]);
    try {
      const open = await whole(s, "open", { url: `${A}/mcp-links.html` });
      expect(open.error, open.text).toBe(false);
      await new Promise(r => setTimeout(r, 800));
      expect(hitsB, "the iframe's redirect").toEqual([]);
      const r = await s.call("do", { action: "click", id: s.id(open.text, "redirect out") });
      expect(r.error).toBe(true);
      expect(r.text).toMatch(/outside allowedOrigins|went back/);
      await new Promise(r => setTimeout(r, 500));
      expect(hitsB).toEqual([]);
      expect((await s.call("view")).text).toContain("Links");
    } finally { await s.close(); }
  });
  it("a listed host is http and https on any port; host:port is that port only", async () => {
    const pb = new URL(B).port;
    const s = await connect(["--allow-domain", "localhost"]);
    try { expect((await whole(s, "open", { url: `${A}/mcp-search.html` })).error).toBe(false); } finally { await s.close(); }
    const pa = new URL(A).port;
    const t = await connect(["--allow-domain", `localhost:${pa}`]);
    try {
      expect((await whole(t, "open", { url: `${A}/mcp-search.html` })).error).toBe(false);
      hitsB.length = 0;
      const r = await t.call("open", { url: `http://localhost:${pb}/x` });
      expect(r.error).toBe(true);
      expect(hitsB).toEqual([]);
    } finally { await t.close(); }
  });
});

describe("answers are checked against the page", () => {
  const LONG = "Alpha " + Array.from({ length: 60 }, (_, i) => "w" + "abcdefghij"[i % 10] + "klmnopqrst"[Math.floor(i / 10)]).join(" ") + " END";
  it("a long title that the view shortens is accepted; two cards side by side read as one object; a digit is accepted", async () => {
    const s = await connect();
    try {
      const open = await whole(s, "open", { url: `${A}/mcp-long.html` });
      expect(open.error, open.text).toBe(false);
      const t = await s.call("read", { what: "title", schema: OBJ({ title: str }), answer: { title: LONG } });
      expect(t.error, t.text).toBe(false);
      const two = await s.call("read", { what: "both cards", schema: OBJ({ balance: str, orders: str }), answer: { balance: "$12.00", orders: "7" } });
      expect(two.error, two.text).toBe(false);
    } finally { await s.close(); }
  });
  it("a number must be on the page as a whole number", async () => {
    const s = await connect();
    try {
      await whole(s, "open", { url: `${A}/mcp-long.html` });
      const n = { type: "object", properties: { n: { type: "number" } }, required: ["n"] };
      for (const bad of [0, 1, 3, 70]) {
        const r = await s.call("read", { what: "a number", schema: n, answer: { n: bad } });
        expect(r.error, `${bad}: ${r.text}`).toBe(true);
        expect(r.text).toMatch(/not on the page/);
      }
      expect((await s.call("read", { what: "orders", schema: n, answer: { n: 7 } })).error).toBe(false);
    } finally { await s.close(); }
  });
});

describe("a read waits for the part of the page it reads to change after the action", () => {
  const ITEMS = { type: "array", items: OBJ({ name: str }) };
  const names = (j: any) => (j?.output?.items ?? []).map((x: any) => x.name);
  const record = async (s: Awaited<ReturnType<typeof connect>>, page: string, who: string, warns?: RegExp) => {
    expect((await whole(s, "learn", { name: who, description: "search", params: { query: "red" } })).error).toBe(false);
    const open = await whole(s, "open", { url: `${A}/${page}` });
    await whole(s, "do", { action: "type", id: s.id(open.text, "textbox"), text: "%query%" });
    await whole(s, "do", { action: "click", id: s.id(open.text, 'button "Search"') });
    await whole(s, "do", { action: "wait", ms: 2200 });
    const r = await whole(s, "read", { what: "items", schema: OBJ({ items: ITEMS }), answer: { items: [{ name: "Red mug" }, { name: "Red scarf" }] } });
    expect(r.json, r.text).toMatchObject({ compiled: true });
    const w = (await whole(s, "save")).json.warnings;
    if (warns) expect(w.join("\n")).toMatch(warns); else expect(w).toEqual([]);
  };
  it("results replaced by a timer, no loading text: the new results, not the old ones, at a slower reply", async () => {
    delay = 700;
    const s = await connect();
    try {
      await record(s, "mcp-timer.html", "timer");
      delay = 3500;
      const run = await whole(s, "skill_timer", { query: "green" });
      expect(run.json, run.text).toMatchObject({ ok: true });
      expect(names(run.json)).toEqual(["Green bowl", "Green tea"]);
    } finally { delay = 300; await s.close(); }
  });
  it("rows that arrive one at a time: all of them, not the first", async () => {
    delay = 800;
    const s = await connect();
    try {
      await record(s, "mcp-rows.html", "rows", /filled in over time/); // save says rows slower than the window are read partly
      delay = 1400;
      const run = await whole(s, "skill_rows", { query: "green" });
      expect(run.json, run.text).toMatchObject({ ok: true });
      expect(names(run.json)).toEqual(["Green bowl", "Green tea"]);
    } finally { delay = 300; await s.close(); }
  });
  it("the next page after a timer: the next page, not the one before", async () => {
    delay = 600;
    const s = await connect();
    try {
      await whole(s, "learn", { name: "pager", description: "page two", params: {} });
      const open = await whole(s, "open", { url: `${A}/mcp-pager.html` });
      expect((await whole(s, "do", { action: "click", id: s.id(open.text, 'button "Next"') })).error).toBe(false);
      await whole(s, "do", { action: "wait", ms: 1800 });
      const r = await whole(s, "read", { what: "items", schema: OBJ({ items: ITEMS }), answer: { items: [{ name: "Item 20" }, { name: "Item 21" }, { name: "Item 22" }] } });
      expect(r.json, r.text).toMatchObject({ compiled: true });
      await whole(s, "save");
      delay = 3500;
      const run = await whole(s, "skill_pager");
      expect(run.json, run.text).toMatchObject({ ok: true });
      expect(names(run.json)).toEqual(["Item 20", "Item 21", "Item 22"]);
    } finally { delay = 300; await s.close(); }
  });
  it("a page that never reacts: the run fails and says the page did not react", async () => {
    delay = 700;
    const s = await connect();
    try {
      await record(s, "mcp-timer.html", "dead");
      delay = -1;
      const run = await whole(s, "skill_dead", { query: "green" });
      expect(run.error).toBe(true);
      expect(run.text).toMatch(/did not react/);
    } finally { delay = 300; await s.close(); }
  });
});

describe("a table with a column holding 0 compiles in both orders", () => {
  const pr = (i: number) => +(5 + i * 1.25).toFixed(2);
  const mugs = Array.from({ length: 30 }, (_, i) => i + 1).filter(i => i % 3 === 1).map(i => ({ item: `Mug ${String(i).padStart(2, "0")}`, price: "$" + pr(i).toFixed(2), stock: Math.floor((pr(i) * 7) % 23) }));
  for (const [order, rows, clicks] of [["ascending", mugs, 0], ["descending", [...mugs].reverse(), 1]] as const) {
    it(order, async () => {
      const s = await connect();
      try {
        await whole(s, "learn", { name: "tbl", description: "mugs", params: {} });
        const o = await whole(s, "open", { url: `${A}/mcp-sorted.html` });
        await whole(s, "do", { action: "type", id: s.id(o.text, "textbox"), text: "Mug" });
        await whole(s, "do", { action: "click", id: s.id(o.text, 'button "Apply"') });
        if (clicks) await whole(s, "do", { action: "click", id: s.id((await whole(s, "view")).text, 'button "Price"') });
        const schema = OBJ({ rows: { type: "array", items: OBJ({ item: str, price: str, stock: { type: "number" } }) } });
        const r = await whole(s, "read", { what: "rows", schema, answer: { rows } });
        expect(r.json, r.text).toMatchObject({ compiled: true });
        await whole(s, "save");
        const run = await whole(s, "skill_tbl");
        expect(run.json, run.text).toMatchObject({ ok: true, modelCalls: 0 });
        expect(run.json.output.rows).toEqual(rows);
      } finally { await s.close(); }
    });
  }
});

describe("a list read after a scroll", () => {
  it("save warns that only what the recording scrolled to is read; with no scroll it does not", async () => {
    const s = await connect();
    try {
      const rows = { type: "array", items: OBJ({ name: str }) };
      for (const scroll of [true, false]) {
        await whole(s, "learn", { name: scroll ? "feed" : "plain", description: "posts", params: {} });
        await whole(s, "open", { url: `${A}/mcp-scroll.html` });
        if (scroll) expect((await whole(s, "do", { action: "scroll", dy: 600 })).error).toBe(false);
        const r = await whole(s, "read", { what: "posts", schema: OBJ({ posts: rows }), answer: { posts: [{ name: "Post A" }, { name: "Post B" }, { name: "Post C" }] } });
        expect(r.json, r.text).toMatchObject({ compiled: true });
        const w: string[] = (await whole(s, "save")).json.warnings;
        expect(w.some(x => /scroll/.test(x) && /infinite scroll/.test(x))).toBe(scroll);
      }
    } finally { await s.close(); }
  });
});

describe("a secret does not leave for another origin", () => {
  it("typing into a form that posts to another origin is refused; nothing reaches that server", async () => {
    hitsB.length = 0;
    const s = await connect(["--secret", `token=GW_TEST_TOKEN@${A}`]);
    try {
      const open = await whole(s, "open", { url: `${A}/mcp-xform.html?a=other` });
      const r = await s.call("do", { action: "type", id: s.id(open.text, "textbox"), text: "%token%" });
      expect(r.error).toBe(true);
      expect(r.text).not.toContain(SECRET);
      expect(r.text).toMatch(/origin|not allowed/i);
      expect(hitsB).toEqual([]);
    } finally { await s.close(); }
  });
  it("a same-origin post that the server answers with a redirect carrying the secret: the other server gets nothing", async () => {
    hitsB.length = 0;
    const s = await connect(["--secret", `token=GW_TEST_TOKEN@${A}`]);
    try {
      const open = await whole(s, "open", { url: `${A}/mcp-relay.html` });
      expect((await s.call("do", { action: "type", id: s.id(open.text, "textbox"), text: "%token%" })).error).toBe(false);
      const r = await s.call("do", { action: "click", id: s.id(open.text, 'button "Go"') });
      await new Promise(r => setTimeout(r, 800));
      expect(r.text).not.toContain(SECRET);
      expect(hitsB).toEqual([]);
    } finally { await s.close(); }
  });
  it("the same redirect with the secret in the address fragment: stopped at the hop too", async () => {
    hitsB.length = 0; relayHash = true;
    const s = await connect(["--secret", `token=GW_TEST_TOKEN@${A}`]);
    try {
      const open = await whole(s, "open", { url: `${A}/mcp-relay.html` });
      expect((await s.call("do", { action: "type", id: s.id(open.text, "textbox"), text: "%token%" })).error).toBe(false);
      await s.call("do", { action: "click", id: s.id(open.text, 'button "Go"') });
      await new Promise(r => setTimeout(r, 800));
      expect(hitsB).toEqual([]);
    } finally { relayHash = false; await s.close(); }
  });
  it("a form whose action a script changes at submit: the request carrying the secret is blocked", async () => {
    hitsB.length = 0;
    const s = await connect(["--secret", `token=GW_TEST_TOKEN@${A}`]);
    try {
      const open = await whole(s, "open", { url: `${A}/mcp-xform.html` });
      expect((await s.call("do", { action: "type", id: s.id(open.text, "textbox"), text: "%token%" })).error).toBe(false);
      const r = await s.call("do", { action: "click", id: s.id(open.text, 'button "Send"') });
      await new Promise(r => setTimeout(r, 500));
      expect(r.text).not.toContain(SECRET);
      expect(hitsB.filter(h => h.startsWith("POST"))).toEqual([]);
    } finally { await s.close(); }
  });
});

describe("a long call", () => {
  it("other tools answer busy at once; the finished reply is kept until result reads it", async () => {
    const s = await connect(["--reply-ms", "1000"]);
    try {
      await whole(s, "learn", { name: "slow", description: "Waits", params: {} });
      await whole(s, "open", { url: `${A}/mcp-search.html` });
      for (let i = 0; i < 3; i++) expect((await whole(s, "do", { action: "wait", ms: 800 })).error).toBe(false);
      await whole(s, "save");
      const first = await s.call("skill_slow");
      expect(first.json).toMatchObject({ running: true });
      const t0 = Date.now();
      const busy = await s.call("view");
      expect(busy.error).toBe(true);
      expect(busy.text).toMatch(/busy.*result/);
      expect(Date.now() - t0).toBeLessThan(800);
      let rest = await s.call("result");
      while (rest.json?.running) rest = await s.call("result");
      expect(rest.json).toMatchObject({ ok: true, tool: "skill_slow" });
      expect((await s.call("result")).error).toBe(true);
      // a reply nobody asked for yet is kept: finish the call, do something else, then ask
      const again = await s.call("skill_slow");
      expect(again.json).toMatchObject({ running: true });
      await new Promise(r => setTimeout(r, 4000));
      expect((await s.call("view")).error).toBe(false);
      expect((await s.call("result")).json).toMatchObject({ ok: true, tool: "skill_slow" });
    } finally { await s.close(); }
  });
});

describe("what the agent is told", () => {
  it("secret names are in the server instructions and the do description; no literal %secret%", async () => {
    const s = await connect(["--secret", `token=GW_TEST_TOKEN@${A}`, "--secret", `other=GW_TEST_TOKEN@${A}`]);
    try {
      expect(s.c.getInstructions()).toMatch(/%token%.*%other%/);
      const d = (await s.c.listTools()).tools.find(t => t.name === "do")!.description!;
      expect(d).toContain("%token%");
      expect(d).not.toContain("%secret%");
      expect(d).not.toContain(SECRET);
    } finally { await s.close(); }
    const n = await connect();
    try { expect((await n.c.listTools()).tools.find(t => t.name === "do")!.description).toMatch(/no secrets are configured/); } finally { await n.close(); }
  });
  it("a skill name that is not a-z 0-9 - is refused, not changed; a param no step uses is warned about; wrong input names the field", async () => {
    const s = await connect();
    try {
      const bad = await whole(s, "learn", { name: "a/b", description: "x" });
      expect(bad.error).toBe(true);
      expect(bad.text).toMatch(/a-z, 0-9 and -/);
      expect((await s.call("learn", { name: "Find Mugs", description: "x" })).text).toMatch(/did you mean "find-mugs"/);
      expect((await s.call("learn", { name: "ok", description: "x", params: "red" })).text).toMatch(/"params" must be an object/);
      expect((await s.call("learn", { name: "unused", description: "x", params: { query: "mug", extra: "zzzz" } })).error).toBe(false);
      const open = await s.call("open", { url: `${A}/mcp-search.html` });
      await s.call("do", { action: "type", id: s.id(open.text, "textbox"), text: "%query%" });
      await s.call("do", { action: "click", id: s.id(open.text, 'button "Search"') });
      const saved = await s.call("save");
      expect(saved.json.warnings.join(" ")).toMatch(/param "extra" is used by no step/);
      expect(saved.json.warnings.join(" ")).not.toMatch(/param "query"/);
      const wrong = await s.call("skill_unused", { query: true, extra: "q" });
      expect(wrong.error).toBe(true);
      expect(wrong.text).toMatch(/"query" must be a string \(got boolean\)/);
      expect((await s.call("do", { action: "click", id: "7" })).text).toMatch(/"id" must be a whole number \(got string\)/);
    } finally { await s.close(); }
  });
});

describe("secrets are never in the files", () => {
  it("(still) the store holds a token, not the value", async () => {
    const s = await connect(["--secret", `token=GW_TEST_TOKEN@${A}`]);
    try {
      await whole(s, "learn", { name: "tok", description: "x" });
      const open = await s.call("open", { url: `${A}/mcp-xform.html` });
      await s.call("do", { action: "type", id: s.id(open.text, "textbox"), text: "%token%" });
      await s.call("do", { action: "wait", ms: 100 });
      await s.call("save");
      expect(allText(s.store)).not.toContain(SECRET);
    } finally { await s.close(); }
  });
});

void Ghostwright; void local;
