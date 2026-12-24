// ghostwright mcp over real stdio, with a scripted MCP client and no model: learn once, then one typed tool call.
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { allText, tempStore } from "./helpers.js";

const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const FIX = new URL("../fixtures/", import.meta.url);
const SECRET = "s3cr3t-Hunter-42";

let site: Server, base: string, changed = false;
beforeAll(async () => {
  site = createServer((req, res) => {
    const f = new URL(req.url || "/", "http://x").pathname.slice(1);
    if (!/^[a-z0-9-]+\.html$/.test(f)) { res.writeHead(404); res.end(); return; }
    // the redesign: the search button is renamed
    const html = readFileSync(new URL(f, FIX), "utf8").replace("__SEARCH__", changed ? "Find" : "Search");
    res.writeHead(200, { "content-type": "text/html" });
    res.end(html);
  });
  await new Promise<void>(r => site.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(r => site.close(() => r())));

interface Session { c: Client; store: string; call(name: string, args?: Record<string, unknown>): Promise<{ text: string; error: boolean; json: any }>; id(view: string, name: string): number; close(): Promise<void> }

async function connect(extra: string[] = [], store = tempStore()): Promise<Session> {
  const env = { ...getDefaultEnvironment(), GW_TEST_TOKEN: SECRET };
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", TSX, cli, "mcp", "--store", store, ...extra], env, stderr: "ignore" }));
  return {
    c, store,
    async call(name, args = {}) {
      const r: any = await c.callTool({ name, arguments: args });
      const text = r.content.map((x: any) => x.text).join("\n");
      let json: any; try { json = JSON.parse(text); } catch { /* plain text */ }
      return { text, error: !!r.isError, json };
    },
    id(view, name) {
      const m = view.split("\n").find(l => l.includes(name) && /\[(\d+)\]/.test(l));
      if (!m) throw new Error(`no [id] for ${name} in:\n${view}`);
      return Number(/\[(\d+)\]/.exec(m)![1]);
    },
    close: () => c.close(),
  };
}

describe("ghostwright mcp", () => {
  it("learns a search once, then skill_<name> replays it with another param: right output, 0 model calls", async () => {
    const s = await connect();
    try {
      const names = (await s.c.listTools()).tools.map(t => t.name);
      expect(names).toEqual(expect.arrayContaining(["open", "view", "do", "read", "learn", "save", "skills"]));
      expect(names.some(n => n.startsWith("skill_"))).toBe(false);

      let listChanged = 0;
      s.c.setNotificationHandler((await import("@modelcontextprotocol/sdk/types.js")).ToolListChangedNotificationSchema, async () => { listChanged++; });

      expect((await s.call("learn", { name: "find-mug", description: "Search the mug shop and return the first hit", params: { query: "red" } })).error).toBe(false);
      const open = await s.call("open", { url: `${base}/mcp-search.html` });
      expect(open.error).toBe(false);
      expect((await s.call("do", { action: "type", id: s.id(open.text, "textbox"), text: "%query%" })).error, "type").toBe(false);
      expect((await s.call("do", { action: "click", id: s.id(open.text, 'button "Search"') })).error, "click").toBe(false);
      const v = (await s.call("view")).text;
      expect(v).toContain("Red mug");
      const read = await s.call("read", { what: "the first hit", schema: { type: "object", properties: { name: { type: "string" }, price: { type: "string" } }, required: ["name", "price"] }, answer: { name: "Red mug", price: "$12.50" } });
      expect(read.error).toBe(false);
      expect(read.json.compiled, read.text).toBe(true);
      const saved = await s.call("save");
      expect(saved.json.saved).toBe("skill_find-mug");
      expect(saved.json.warnings).toEqual([]);

      await vi_waitFor(() => listChanged > 0);
      const skill = (await s.c.listTools()).tools.find(t => t.name === "skill_find-mug")!;
      expect(skill.description).toContain("Search the mug shop");
      expect(skill.inputSchema).toMatchObject({ type: "object", properties: { query: { type: "string" } }, required: ["query"] });

      const run = await s.call("skill_find-mug", { query: "green" });
      expect(run.error, run.text).toBe(false);
      expect(run.json.ok).toBe(true);
      expect(run.json.output).toMatchObject({ name: "Green bowl", price: "$18.25" });
      expect(run.json.modelCalls).toBe(0);
      expect(run.json.steps.length).toBeGreaterThan(1);
      expect(typeof run.json.ms).toBe("number");
      expect((await s.call("skills")).json[0].name).toBe("skill_find-mug");

      // the page changes: no hidden success; which step, why, the view, and the browser stays there
      changed = true;
      const bad = await s.call("skill_find-mug", { query: "blue" });
      expect(bad.error).toBe(true);
      expect(bad.json.ok).toBe(false);
      expect(bad.json.step).toBeTruthy();
      expect(bad.json.reason).toMatch(/failed/);
      expect(bad.json.view).toContain("Find");
      // the host finishes on the page it was left on
      expect((await s.call("do", { action: "click", id: s.id(bad.json.view, 'button "Find"') })).error).toBe(false);
    } finally { changed = false; await s.close(); }
  });

  it("an uncompiled read is said so, and a replay returns the page view for the host to read", async () => {
    const s = await connect();
    try {
      await s.call("learn", { name: "mug-count", description: "How many hits", params: {} });
      const open = await s.call("open", { url: `${base}/mcp-search.html` });
      await s.call("do", { action: "type", id: s.id(open.text, "textbox"), text: "mug", submit: true });
      // "2 found" is on the page, but the number 2 is not a text a read can compile from
      const read = await s.call("read", { what: "how many hits", schema: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] }, answer: { summary: "2 found" } });
      expect(read.error, read.text).toBe(false);
      // an answer that is not on the page is refused
      const lie = await s.call("read", { what: "x", schema: { type: "object", properties: { v: { type: "string" } }, required: ["v"] }, answer: { v: "Purple teapot" } });
      expect(lie.error).toBe(true);
      expect(lie.text).toMatch(/not on the page/);
      if (!read.json.compiled) {
        const saved = await s.call("save");
        expect(saved.json.warnings.join(" ")).toMatch(/did not compile/);
        const run = await s.call("skill_mug-count");
        expect(run.error).toBe(true);
        expect(run.json.reason).toMatch(/compile/);
        expect(run.json.view).toContain("found");
      }
    } finally { await s.close(); }
  });

  it("a secret typed through do: in no tool result, not in the saved flow or the traces", async () => {
    const s = await connect(["--secret", `token=GW_TEST_TOKEN@${base}`]);
    try {
      await s.call("learn", { name: "connect", description: "Connect", params: {} });
      const open = await s.call("open", { url: `${base}/mcp-token.html` });
      const typed = await s.call("do", { action: "type", id: s.id(open.text, "textbox"), text: "%token%" });
      expect(typed.error, typed.text).toBe(false);
      const submit = await s.call("do", { action: "click", id: s.id(open.text, 'button "Connect"') });
      expect(submit.error, submit.text).toBe(false);
      const view = await s.call("view");
      expect(view.text).toContain("Connected with");
      const saved = await s.call("save");
      expect(saved.error).toBe(false);
      for (const r of [open, typed, submit, view, saved]) expect(r.text).not.toContain(SECRET);
      expect(allText(s.store)).not.toContain(SECRET);
      expect(allText(s.store)).toContain("{{secret:");
    } finally { await s.close(); }
  });

  it("a secret is refused on another origin: nothing is typed", async () => {
    const s = await connect(["--secret", "token=GW_TEST_TOKEN@https://app.example.test"]);
    try {
      const open = await s.call("open", { url: `${base}/mcp-token.html` });
      const typed = await s.call("do", { action: "type", id: s.id(open.text, "textbox"), text: "%token%" });
      expect(typed.error).toBe(true);
      expect(typed.text).not.toContain(SECRET);
      expect(typed.text).toMatch(/origin|not allowed|refus|nothing was typed/i);
      expect((await s.call("view")).text).not.toContain(SECRET);
    } finally { await s.close(); }
  });

  it("a call still running at the reply limit answers running: true, and result() returns the rest", async () => {
    const s = await connect(["--reply-ms", "1000"]);
    // the first call starts Chrome and can be over the limit too: wait for it with result()
    const c = async (name: string, args?: Record<string, unknown>) => { let r = await s.call(name, args); while (r.json?.running) r = await s.call("result"); return r; };
    try {
      await c("learn", { name: "slow", description: "Waits", params: {} });
      await c("open", { url: `${base}/mcp-search.html` });
      // each wait is under the 1 s limit; the replay of the three is over it
      for (let i = 0; i < 3; i++) expect((await c("do", { action: "wait", ms: 800 })).error).toBe(false);
      expect((await c("save")).error).toBe(false);
      expect((await c("result")).error, "nothing is running yet").toBe(true);
      const t0 = Date.now();
      const first = await s.call("skill_slow");
      expect(first.json).toMatchObject({ running: true });
      expect(Date.now() - t0).toBeLessThan(3500);
      let rest = await s.call("result");
      for (let i = 0; rest.json?.running && i < 20; i++) rest = await s.call("result");
      expect(rest.json, rest.text).toMatchObject({ ok: true, modelCalls: 0 });
    } finally { await s.close(); }
  });

  it("--allow-domain: open outside the listed hosts is a tool error; inside it works", async () => {
    const s = await connect(["--allow-domain", "127.0.0.1"]);
    try {
      expect((await s.call("open", { url: "http://localhost:1/x.html" })).error).toBe(true);
      expect((await s.call("open", { url: `${base}/mcp-search.html` })).error).toBe(false);
    } finally { await s.close(); }
    const t = await connect(["--allow-domain", "example.test"]);
    try {
      const r = await t.call("open", { url: `${base}/mcp-search.html` });
      expect(r.error).toBe(true);
      expect(r.text).toMatch(/allowed|origin|refus/i);
    } finally { await t.close(); }
  });

  it("the purchase guard refusal comes through as a tool error, and nothing happens", async () => {
    const s = await connect();
    try {
      const open = await s.call("open", { url: `${base}/v02-tiers.html` });
      const r = await s.call("do", { action: "click", id: s.id(open.text, 'button "Subscribe"') });
      expect(r.error).toBe(true);
      expect(r.text).toMatch(/purchase_blocked/);
      expect((await s.call("view")).text).toContain("Nothing done");
    } finally { await s.close(); }
  });
});

async function vi_waitFor(f: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!f()) { if (Date.now() > end) throw new Error("timed out"); await new Promise(r => setTimeout(r, 50)); }
}
