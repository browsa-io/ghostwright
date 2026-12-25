// 0.4 gate fixes: downloads in other tabs / by script / by slow navigation, upload through a button,
// values read from the page in addresses and text, push refusals, install flags.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FlowError, secret, type Ghostwright } from "../../src/index.js";
import { mockModel } from "../mock-model.js";
import { recipeErrors } from "../recipe-schema.js";
import { startSite, type Site } from "../v04-site.js";
import { open, tempStore } from "./helpers.js";
import { connect, whole } from "./mcp-helpers.js";

let site: Site, base: string, work: string;
beforeAll(async () => { work = mkdtempSync(join(process.cwd(), ".gw04g-")); site = await startSite(); base = site.base; });
afterAll(async () => { await site.close(); rmSync(work, { recursive: true, force: true }); });
beforeEach(() => site.reset());

const idOf = async (gw: Ghostwright, name: string) => (await gw.observe()).elements.find(e => e.name === name)!.id;
const dlDir = (store: string, name: string) => join(store, "downloads", name);
const say = (gw: Ghostwright) => gw.page.evaluate(() => document.body.innerText);
const latest = { type: "object", properties: { invoice: { type: "string" } }, required: ["invoice"] };

describe("0.4 gate: downloads the click does not wait for", () => {
  for (const [label, button, file, body] of [
    ["opens in a new tab (target=_blank, attachment)", "Invoice in a new tab", "invoice-TAB.txt", "invoice TAB\n"],
    ["is a blob link the page clicks", "Blob invoice", "blob.txt", "blob invoice\n"],
    ["starts 400 ms later (location.href)", "Delayed invoice", "invoice-LATE.txt", "invoice LATE\n"],
    ["is fetched, turned into a blob and clicked", "Fetched invoice", "fetched.txt", "invoice FETCH\n"],
  ] as const) {
    it(`a download that ${label} is recorded as a download step and saved on replay`, async () => {
      const store = tempStore();
      const gw = await open({ store });
      try {
        const flow = await gw.flow("late-dl");
        await flow.goto(`${base}/v04b.html`);
        expect((await flow.do({ action: "click", id: await idOf(gw, button) })).ok).toBe(true);
        const recipe = await flow.save();
        expect(recipe.steps[1]).toMatchObject({ kind: "click", download: true });
        await gw.goto(`${base}/v04b.html`);
        const run = await gw.run("late-dl");
        expect(run.meta.modelCalls).toBe(0);
        expect(run.downloads!.map(d => d.name)).toEqual([file]);
        expect(readdirSync(dlDir(store, "late-dl"))).toEqual([file]);
        expect(readFileSync(run.downloads![0].path, "utf8")).toBe(body);
      } finally { await gw.close(); }
    });
  }

  it("a flow with no steps is not saved: SDK and MCP say so", async () => {
    const gw = await open({ store: tempStore() });
    try {
      const flow = await gw.flow("empty");
      await expect(flow.save()).rejects.toMatchObject({ code: "flow_empty" });
      flow.discard();
    } finally { await gw.close(); }
    const s = await connect();
    try {
      expect((await s.call("learn", { name: "empty", description: "nothing" })).error).toBe(false);
      const r = await s.call("save");
      expect(r.error).toBe(true);
      expect(r.text).toMatch(/no steps/);
    } finally { await s.close(); }
  });
});

describe("0.4 gate: a download started by navigation is bounded by downloadTimeoutMs", () => {
  it("a replay fails near the limit, not when the file ends", async () => {
    const store = tempStore();
    const gw = await open({ store });
    try {
      const flow = await gw.flow("dl-slow");
      await flow.goto(`${base}/v04b.html`);
      expect((await flow.goto(`${base}/dl/slow?ms=100`)).ok).toBe(true);
      const r = await flow.save();
      gw.store.promote({ ...r, version: 2, steps: r.steps.map(s => (s.download ? { ...s, url: `${base}/dl/slow?ms=20000` } : s)) });
      const t0 = Date.now();
      const e: any = await gw.run("dl-slow", {}, { downloadTimeoutMs: 2000 }).catch(x => x);
      expect(e).toBeInstanceOf(FlowError);
      expect(e.code).toBe("download_failed");
      expect(e.message).toMatch(/did not finish in 2 s/);
      expect(Date.now() - t0).toBeLessThan(8000);
      expect(existsSync(dlDir(store, "dl-slow")) ? readdirSync(dlDir(store, "dl-slow")) : []).toEqual([]);
    } finally { await gw.close(); }
  }, 60_000);

  it("recording one that answers later than the navigation watchdog does not fail with a navigation error", async () => {
    const gw = await open({ store: tempStore() });
    try {
      (gw.session as any).navAnswerMs = 1000;
      const flow = await gw.flow("dl-slow-rec");
      await flow.goto(`${base}/v04b.html`);
      const r = await flow.goto(`${base}/dl/slow?ms=3500`);
      expect(r.reason ?? "").not.toMatch(/no answer/);
      expect(r.ok).toBe(true);
      expect((await flow.save()).steps[1]).toMatchObject({ kind: "navigate", download: true });
    } finally { await gw.close(); }
  }, 60_000);
});

describe("0.4 gate: upload through a styled button", () => {
  it("clicks the button, answers the file chooser, and replays the same way; no chooser fails clearly", async () => {
    const doc = join(work, "up.txt");
    writeFileSync(doc, "paid");
    const gw = await open({ store: tempStore() });
    try {
      await gw.goto(`${base}/v04b.html`);
      const flow = await gw.flow("up-btn", { params: { doc } });
      await flow.goto(`${base}/v04b.html`);
      const r = await flow.do({ action: "upload", id: await idOf(gw, "Choose file"), files: ["%doc%"] });
      expect(r.ok, r.reason).toBe(true);
      expect(await say(gw)).toContain("HOLDS up.txt");
      const recipe = await flow.save();
      expect(recipe.steps[1]).toMatchObject({ kind: "type", upload: true, text: "{{doc}}" });
      await gw.goto(`${base}/v04b.html`);
      await gw.run("up-btn", { doc });
      expect(await say(gw)).toContain("HOLDS up.txt");

      const bad = await gw.flow("up-none", { params: { doc } });
      await bad.goto(`${base}/v04b.html`);
      const f = await bad.do({ action: "upload", id: await idOf(gw, "Does nothing"), files: ["%doc%"] });
      expect(f.ok).toBe(false);
      expect(f.reason).toMatch(/opened no file chooser/);
      bad.discard();
    } finally { await gw.close(); }
  }, 60_000);
});

describe("0.4 gate: values read from the page", () => {
  it("a value with / .. ? # in an address is percent-encoded, so it stays one path segment", async () => {
    const gw = await open({ model: mockModel({ extract: () => ({ invoice: site.st.invoice }) }), store: tempStore() });
    try {
      const flow = await gw.flow("enc");
      await flow.goto(`${base}/v04.html`);
      await flow.extract("the latest invoice number", latest);
      expect((await flow.goto(`${base}/order/%saved.s2.invoice%`)).ok).toBe(true);
      await flow.save();
      site.st.invoice = "x/../../admin?inv=PWNED#";
      site.hits.length = 0;
      await gw.run("enc");
      expect(site.hits.some(h => h.startsWith("/admin"))).toBe(false);
      expect(site.hits).toContain("/order/x%2F..%2F..%2Fadmin%3Finv%3DPWNED%23");
    } finally { await gw.close(); }
  });

  it("a read value that looks like a secret or a param is typed as plain text, never expanded", async () => {
    const gw = await open({ model: mockModel({ extract: () => ({ invoice: site.st.invoice }) }), store: tempStore(), secrets: { pw: secret("real-secret-value-9", { origins: ["127.0.0.1"] }) } });
    try {
      const flow = await gw.flow("plain", { params: { q: "zzzz" } });
      await flow.goto(`${base}/v04.html`);
      await flow.extract("the latest invoice number", latest);
      expect((await flow.do({ action: "type", id: await idOf(gw, "Filter invoices"), text: "%saved.s2.invoice%" })).ok).toBe(true);
      await flow.save();
      for (const v of ["{{secret:pw}}", "%pw%", "{{q}}"]) {
        site.st.invoice = v;
        await gw.run("plain", { q: "PARAMVALUE" });
        const t = await say(gw);
        expect(t).toContain("FILTER " + v);
        expect(t).not.toMatch(/real-secret-value-9|PARAMVALUE/);
      }
    } finally { await gw.close(); }
  });

  it("typed text equal to a read value only inside longer text stays literal; literal: true keeps the whole value literal", async () => {
    const gw = await open({ model: mockModel({ extract: () => ({ invoice: "A-1042" }) }), store: tempStore() });
    try {
      const flow = await gw.flow("lit");
      await flow.goto(`${base}/v04.html`);
      await flow.extract("the latest invoice number", latest);
      const r = await flow.do({ action: "type", id: await idOf(gw, "Filter invoices"), text: "A-1042" }, { literal: true });
      expect(r.result).not.toMatch(/reference:/);
      expect((await flow.save()).steps[2].text).toBe("A-1042");
    } finally { await gw.close(); }
  });

  it("a param whose example is 12 does not rewrite 127.0.0.1 in a saved address", async () => {
    const gw = await open({ store: tempStore() });
    try {
      const flow = await gw.flow("host", { params: { q: "12" } });
      await flow.goto(`${base}/order/12`);
      const recipe = await flow.save();
      expect(recipe.steps[0].url).toBe(`${base}/order/{{q}}`);
      expect(recipe.steps[0].url).toContain("127.0.0.1");
    } finally { await gw.close(); }
  });
});

describe("0.4 gate: a long download name keeps its extension", () => {
  it("cut to 200 characters, still .txt", async () => {
    const store = tempStore();
    const gw = await open({ store });
    try {
      const flow = await gw.flow("dl-long");
      await flow.goto(`${base}/v04.html`);
      expect((await flow.goto(`${base}/dl/long`)).ok).toBe(true);
      await flow.save();
      const run = await gw.run("dl-long");
      const n = run.downloads![0].name;
      expect(n.length).toBeLessThanOrEqual(200);
      expect(n).toMatch(/^n+\.txt$/);
    } finally { await gw.close(); }
  });
});

describe("0.4 gate: the MCP tools tell an agent to read first", () => {
  it("learn and do say a page value must be read() first; do takes literal", async () => {
    const s = await connect();
    try {
      const tools = (await s.c.listTools()).tools;
      for (const n of ["learn", "do"]) expect(tools.find(t => t.name === n)!.description).toMatch(/read\(\) first[\s\S]*literal value|literal value[\s\S]*read\(\)/);
      expect((tools.find(t => t.name === "do")!.inputSchema as any).properties.literal.type).toBe("boolean");
    } finally { await s.close(); }
  });
});

describe("0.4 second gate", () => {
  it("a download that begins seconds after a click (Preparing your file...) belongs to that click; replay waits for it", async () => {
    const store = tempStore();
    const gw = await open({ store });
    try {
      const flow = await gw.flow("late5");
      await flow.goto(`${base}/v04b.html`);
      expect((await flow.do({ action: "click", id: await idOf(gw, "Prepare file") })).ok).toBe(true);
      await new Promise(r => setTimeout(r, 6500)); // the agent looks at the page; the file starts after 5 s
      const recipe = await flow.save();
      expect(recipe.steps[1]).toMatchObject({ kind: "click", download: true });
      expect(recipe.steps[1].download_after_ms).toBeGreaterThan(3000);
      expect(recipeErrors(recipe)).toBe("");
      await gw.goto(`${base}/v04b.html`);
      const run = await gw.run("late5");
      expect(run.downloads!.map(d => d.name)).toEqual(["invoice-SLOW.txt"]);
    } finally { await gw.close(); }
  }, 90_000);

  it("an action that failed while recording is in the save warnings, over MCP too; so are a literal identifier and an automatic reference", async () => {
    const s = await connect();
    try {
      await s.call("learn", { name: "g2", description: "d" });
      const open1 = await s.call("open", { url: `${base}/v04b.html` });
      const bad = await s.call("do", { action: "click", id: s.id(open1.text, "Does nothing") });
      expect(bad.error).toBe(true);
      const dl = await s.call("do", { action: "click", id: s.id(open1.text, "Download INV-100") });
      expect(dl.text).toMatch(/literal: step s2 is saved with the exact value "INV-100": if it depends on the input, discard, learn again and this time read\(\) the value that appears in the name, then click the element \(or pass it as an input\)/);
      const saved = await s.call("save");
      const w = saved.json.warnings.join("\n");
      expect(w).toMatch(/1 instruction failed while recording/);
      expect(w).toMatch(/step s2 is saved with the exact value "INV-100": if it depends on the input, discard, learn again and this time read/);
    } finally { await s.close(); }
    const s2 = await connect();
    try {
      await s2.call("learn", { name: "g3", description: "d" });
      const o = await s2.call("open", { url: `${base}/v04.html` });
      const rd = await s2.call("read", { what: "the first invoice number", schema: { type: "object", properties: { invoice: { type: "string" } }, required: ["invoice"] }, answer: { invoice: "A-1042" } });
      expect(rd.error, rd.text).toBe(false);
      const t = await s2.call("do", { action: "type", id: s2.id(o.text, "Filter invoices"), text: "A-1042" });
      expect(t.text).toMatch(/reference: step s3 uses/);
      expect(t.text).not.toMatch(/\nliteral: step/);
      const saved = await s2.call("save");
      expect(saved.json.warnings.join("\n")).toMatch(/step s3 uses \{\{saved\.s2\.invoice\}\}/);
    } finally { await s2.close(); }
  }, 90_000);

  it("save over MCP refuses a flow with inputs that holds an identifier from the page; re-recorded with a read, accepted, or without inputs it saves", async () => {
    const s = await connect();
    const rd = { what: "the latest invoice number", schema: { type: "object", properties: { invoice: { type: "string" } }, required: ["invoice"] }, answer: { invoice: "A-1042" } };
    try {
      await s.call("learn", { name: "inv-a", description: "d", params: { customer: "Ada" } });
      const o = await s.call("open", { url: `${base}/v04.html` });
      await s.call("do", { action: "type", id: s.id(o.text, "Filter invoices"), text: "%customer%" });
      await s.call("do", { action: "click", id: s.id(o.text, "A-1042") });
      const no = await s.call("save");
      expect(no.error).toBe(true);
      expect(no.text).toMatch(/^NOT SAVED .*step s3 \(the exact value "A-1042"\).*call discard, then learn again with the same params.*click or choose the element.*accept_literals: true/);
      expect((await s.call("skills")).json).toEqual([]);
      // the recording is still open: accept_literals saves it as it is
      const yes = await s.call("save", { accept_literals: true });
      expect(yes.json.saved).toBe("skill_inv-a");
      expect(yes.json.warnings.join("\n")).toMatch(/exact value "A-1042"/);

      // re-recorded: read first, click by the reference
      await s.call("learn", { name: "inv-b", description: "d", params: { customer: "Ada" } });
      const o2 = await s.call("open", { url: `${base}/v04.html` });
      const r = await s.call("read", rd);
      expect(r.error, r.text).toBe(false);
      await s.call("do", { action: "type", id: s.id(o2.text, "Filter invoices"), text: "%customer%" });
      expect((await s.call("do", { action: "click", id: s.id(o2.text, "A-1042") })).error).toBe(false);
      const sb = await s.call("save"); expect(sb.text).toMatch(/skill_inv-b/); expect(sb.json.warnings.join("\n")).not.toMatch(/exact value/);

      // no inputs: saved as before
      await s.call("learn", { name: "inv-c", description: "d" });
      const o3 = await s.call("open", { url: `${base}/v04.html` });
      await s.call("do", { action: "click", id: s.id(o3.text, "A-1042") });
      expect((await s.call("save")).json.saved).toBe("skill_inv-c");
    } finally { await s.close(); }
  }, 90_000);

  it("a read value inside a clicked name is a reference: read then click saves and replays for another customer; literal: true keeps it and save refuses", async () => {
    const dir = tempStore();
    const s = await connect(["--downloads", dir]);
    const rd = { what: "the latest invoice number", schema: { type: "object", properties: { invoice: { type: "string" } }, required: ["invoice"] }, answer: { invoice: "A-1042" } };
    try {
      await s.call("learn", { name: "inv-d", description: "d", params: { customer: "Ada" } });
      const o = await s.call("open", { url: `${base}/v04.html` });
      const r = await s.call("read", rd);
      expect(r.error, r.text).toBe(false);
      await s.call("do", { action: "type", id: s.id(o.text, "Filter invoices"), text: "%customer%" });
      const c = await s.call("do", { action: "click", id: s.id(o.text, "Download A-1042"), download: true });
      expect(c.error, c.text).toBe(false);
      expect(c.text).toMatch(/reference: step s4 uses \{\{saved\.s2\.invoice\}\}/);
      expect(c.text).not.toMatch(/\nliteral: step/);
      const saved = await s.call("save");
      expect(saved.json?.saved, saved.text).toBe("skill_inv-d");
      expect(saved.json.warnings.join("\n")).not.toMatch(/exact value/);
      site.st.invoice = "B-2077";
      const run = await whole(s, "skill_inv-d", { customer: "Bo" });
      expect(run.error, run.text).toBe(false);
      expect(run.json.downloads.map((d: any) => d.name)).toEqual(["invoice-B-2077.txt"]);

      // literal: true keeps the literal; with inputs, save refuses
      site.st.invoice = "A-1042";
      await s.call("learn", { name: "inv-e", description: "d", params: { customer: "Ada" } });
      const o2 = await s.call("open", { url: `${base}/v04.html` });
      await s.call("read", rd);
      await s.call("do", { action: "type", id: s.id(o2.text, "Filter invoices"), text: "%customer%" });
      const l = await s.call("do", { action: "click", id: s.id(o2.text, "Download A-1042"), download: true, literal: true });
      expect(l.text).toMatch(/\nliteral: step s4 is saved with the exact value "A-1042"/);
      const no = await s.call("save");
      expect(no.error).toBe(true);
      expect(no.text).toMatch(/^NOT SAVED/);
    } finally { await s.close(); }
  }, 90_000);

  it("a reference that is the whole address opens it: a path, a full address on the same origin; another host is refused unless allowed", async () => {
    const reads = { "s2": "/order/P-88", "s3": `${base}/order/L-77`, "s4": base.replace("127.0.0.1", "localhost") + "/order/F-1" };
    const model = mockModel({ extract: (i) => (/path/.test(i) ? { v: reads.s2 } : /link/.test(i) ? { v: reads.s3 } : { v: reads.s4 }) });
    const sch = { type: "object", properties: { v: { type: "string" } }, required: ["v"] };
    const gw = await open({ model, store: tempStore() });
    try {
      const flow = await gw.flow("whole");
      await flow.goto(`${base}/v04b.html`);
      expect((await flow.extract("the path", sch)).refs).toEqual(["%saved.s2.v%"]);
      expect((await flow.extract("the link", sch)).refs).toEqual(["%saved.s3.v%"]);
      expect((await flow.extract("the other host", sch)).refs).toEqual(["%saved.s4.v%"]);
      const a = await flow.goto("%saved.s2.v%");
      expect(a.ok, a.reason).toBe(true);
      expect(await say(gw)).toContain("Order P-88");
      await flow.goto(`${base}/v04b.html`);
      expect((await flow.goto("%saved.s3.v%")).ok).toBe(true);
      expect(await say(gw)).toContain("Order L-77");
      await flow.goto(`${base}/v04b.html`);
      const far = await flow.goto("%saved.s4.v%");
      expect(far.ok).toBe(false);
      expect(far.reason).toMatch(/localhost:\d+ was refused/);
      const recipe = await flow.save();
      expect(recipe.steps.filter(s => s.kind === "navigate").map(s => s.url)).toEqual([`${base}/v04b.html`, "{{saved.s2.v}}", `${base}/v04b.html`, "{{saved.s3.v}}", `${base}/v04b.html`]);
      await gw.goto(`${base}/v04b.html`);
      await gw.run("whole");
      expect(await say(gw)).toContain("Files");
    } finally { await gw.close(); }
    // an allow-list that names the other host lets it through
    const gw2 = await open({ model, store: tempStore(), allowedOrigins: ["127.0.0.1", "localhost"] });
    try {
      const flow = await gw2.flow("whole2");
      await flow.goto(`${base}/v04b.html`);
      await flow.extract("the other host", sch);
      expect((await flow.goto("%saved.s2.v%")).ok).toBe(true);
      expect(await say(gw2)).toContain("Order F-1");
      flow.discard();
    } finally { await gw2.close(); }
  }, 90_000);

  it("do with download: true waits for a file that starts seconds later, saves the step with the measured delay, and fails when none comes", async () => {
    const store = tempStore();
    const gw = await open({ store, downloadTimeoutMs: 20000 });
    try {
      const flow = await gw.flow("must-dl");
      await flow.goto(`${base}/v04b.html`);
      const r = await flow.do({ action: "click", id: await idOf(gw, "Prepare file") }, { download: true });
      expect(r.ok, r.reason).toBe(true);
      const recipe = await flow.save(); // right after the click: nothing is missed
      expect(recipe.steps[1]).toMatchObject({ kind: "click", download: true });
      expect(recipe.steps[1].download_after_ms).toBeGreaterThan(2000);
      await gw.goto(`${base}/v04b.html`);
      expect((await gw.run("must-dl")).downloads!.map(d => d.name)).toEqual(["invoice-SLOW.txt"]);
    } finally { await gw.close(); }
    const gw2 = await open({ store: tempStore(), downloadTimeoutMs: 1500, warnings: false });
    try {
      const flow = await gw2.flow("no-dl");
      await flow.goto(`${base}/v04b.html`);
      const bad = await flow.do({ action: "click", id: await idOf(gw2, "Toggle") }, { download: true }).catch(e => e);
      expect(bad.ok).toBe(false);
      expect(bad.reason).toMatch(/started no download within 2 s \(download: true says it must\)/);
      expect(flow.steps.length).toBe(1);
      flow.discard();
    } finally { await gw2.close(); }
  }, 120_000);

  it("only a clicked name or a chosen option is flagged as a hardwired identifier; typed text is not; replay says so when it is not found", async () => {
    const store = tempStore();
    const gw = await open({ store, warnings: false });
    try {
      const flow = await gw.flow("hard");
      await flow.goto(`${base}/v04.html`);
      const t = await flow.do({ action: "type", id: await idOf(gw, "Filter invoices"), text: "90210 2026-01-05 555-0100" });
      expect(t.result).not.toMatch(/literal:/);
      await gw.goto(`${base}/v04b.html`);
      const c = await flow.do({ action: "click", id: await idOf(gw, "Download INV-100") });
      expect(c.result).toMatch(/literal: step s4 is saved with the exact value "INV-100"/);
      const recipe = await flow.save();
      gw.store.promote({ ...recipe, version: 2, steps: recipe.steps.map(s => (s.target?.name === "Download INV-100" ? { ...s, target: { ...s.target, name: "Download INV-999" }, download: undefined } : s)) });
      await gw.goto(`${base}/v04b.html`);
      const e: any = await gw.run("hard").catch(x => x);
      expect(e).toBeInstanceOf(FlowError);
      expect(e.message).toMatch(/this step was recorded with the exact value "INV-999", so it only finds that one: record it again, read\(\) the value that appears in the name first/);
    } finally { await gw.close(); }
  }, 120_000);

  it("a read of an address compiles to a page read in each form: text of an element, a link's href, a path", async () => {
    const forms: [string, string][] = [["text", `${base}/order/L-77`], ["path", "/order/P-88"], ["href path", "/order/H-1"], ["href full", `${base}/order/H-2`]];
    let now = forms[0][1];
    const gw = await open({ model: mockModel({ extract: () => ({ link: now }) }), store: tempStore() });
    try {
      for (const [label, v] of forms) {
        now = v;
        const flow = await gw.flow("lk-" + label.replace(" ", "-"));
        await flow.goto(`${base}/v04b.html`);
        const r = await flow.extract("the link", { type: "object", properties: { link: { type: "string" } }, required: ["link"] });
        expect(r.meta.layer, label).toBe("css");
        expect((await flow.goto("%saved.s2.link%")).ok, label).toBe(true);
        await flow.save();
        await gw.goto(`${base}/v04b.html`);
        const run = await gw.run("lk-" + label.replace(" ", "-"));
        expect(run.meta.modelCalls, label).toBe(0);
        expect(await say(gw)).toContain("Order " + v.split("/order/")[1]);
      }
    } finally { await gw.close(); }
  }, 120_000);
});
