// 0.4: a value read in one step used by a later step, upload and download in saved flows.
// Local fixture pages, headless, no model for replays, no outside network.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FlowError, type Ghostwright } from "../../src/index.js";
import { mockModel, pageOf, pick } from "../mock-model.js";
import { recipeErrors } from "../recipe-schema.js";
import { startSite, type Site } from "../v04-site.js";
import { allText, open, tempStore } from "./helpers.js";

let site: Site, base: string, work: string;
let st: Site["st"];
let uploads: Site["uploads"];
beforeAll(async () => {
  work = mkdtempSync(join(process.cwd(), ".gw04-"));
  site = await startSite();
  base = site.base; st = site.st; uploads = site.uploads;
});
afterAll(async () => { await site.close(); rmSync(work, { recursive: true, force: true }); });
beforeEach(() => site.reset());

const say = (gw: Ghostwright) => gw.page.evaluate(() => document.body.innerText);
const inv = (_i: string) => ({ invoice: st.invoice });
const latest = { type: "object", properties: { invoice: { type: "string" } }, required: ["invoice"] };
const idOf = async (gw: Ghostwright, name: string) => (await gw.observe()).elements.find(e => e.name === name)!.id;
const file = (name: string, text: string) => { const p = join(work, name); writeFileSync(p, text); return p; };

describe("0.4: a value read earlier, used later", () => {
  it("typed text and a chosen option use the value read in this run", async () => {
    const gw = await open({ model: mockModel({ extract: (i) => (/price/.test(i) ? { price: st.price } : inv(i)) }), store: tempStore() });
    try {
      const flow = await gw.flow("ref-type");
      await flow.goto(`${base}/v04.html`);
      const a = await flow.extract("the latest invoice number", latest);
      expect(a.meta.layer).toBe("css");
      expect(a.refs).toEqual(["%saved.s2.invoice%"]);
      const b = await flow.extract("the total price", { type: "object", properties: { price: { type: "string" } }, required: ["price"] });
      expect(b.refs).toEqual(["%saved.s3.price%"]);
      // the placeholder form, the way an MCP agent writes it
      expect((await flow.do({ action: "type", id: await idOf(gw, "Filter invoices"), text: "%saved.s2.invoice%" })).ok).toBe(true);
      // a literal equal to the read value, the way a model-driven act types it
      expect((await flow.do({ action: "select", id: await idOf(gw, "Pick tier"), option: "$45" })).ok).toBe(true);
      const recipe = await flow.save();
      expect(recipeErrors(recipe)).toBe("");
      const by = Object.fromEntries(recipe.steps.map(s => [s.id, s]));
      expect(by.s2.save_as).toBe("s2");
      expect(by.s3.save_as).toBe("s3");
      expect(by.s4).toMatchObject({ kind: "type", text: "{{saved.s2.invoice}}" });
      expect(by.s5).toMatchObject({ kind: "select", value: "{{saved.s3.price}}" });
      expect(JSON.stringify([by.s4.text, by.s5.value])).not.toMatch(/A-1042|\$45/);

      // the page now has other data: the replay types and chooses what it reads now
      Object.assign(st, { invoice: "B-2077", price: "$99" });
      const run = await gw.run("ref-type");
      expect(run.meta.modelCalls).toBe(0);
      expect(run.steps.every(s => s.layer !== "model")).toBe(true);
      expect(await say(gw)).toMatch(/FILTER B-2077[\s\S]*TIER \$99/);
    } finally { await gw.close(); }
  });

  it.each([
    ["In stock (22 available)", 22, "In stock (20 available)", "20", "integer"],
    ["\u00a351.77", 51.77, "\u00a353.74", "53.74", "number"],
    ["45.50", 45.5, "46.10", "46.1", "number"],
  ])("a reference types the read's output value, not the page text: %s -> %s", async (first, answer, next, want, type) => {
    const gw = await open({ model: mockModel({ extract: (i) => (/price/.test(i) ? { price: answer } : inv(i)) }), store: tempStore() });
    try {
      st.price = first;
      const flow = await gw.flow("ref-coerced");
      await flow.goto(`${base}/v04.html`);
      const r = await flow.extract("the total price", { type: "object", properties: { price: { type } }, required: ["price"] });
      expect(r.refs).toEqual(["%saved.s2.price%"]);
      expect((await flow.goto(`${base}/order/%saved.s2.price%`)).ok).toBe(true);
      const recipe = await flow.save();
      expect(recipe.steps[2]).toMatchObject({ kind: "navigate", url: `${base}/order/{{saved.s2.price}}` });
      st.price = next;
      const run = await gw.run("ref-coerced");
      expect(run.output).toEqual({ price: Number(want) });
      expect(await say(gw)).toContain(`Order ${want}`);
    } finally { await gw.close(); }
  });

  it("an address opened later uses the value read in this run", async () => {
    const gw = await open({ model: mockModel({ extract: inv }), store: tempStore() });
    try {
      const flow = await gw.flow("ref-open");
      await flow.goto(`${base}/v04.html`);
      await flow.extract("the latest invoice number", latest);
      expect((await flow.goto(`${base}/order/%saved.s2.invoice%`)).ok).toBe(true);
      const recipe = await flow.save();
      expect(recipe.steps[2]).toMatchObject({ kind: "navigate", url: `${base}/order/{{saved.s2.invoice}}` });
      Object.assign(st, { invoice: "B-2077" });
      await gw.run("ref-open");
      expect(await say(gw)).toContain("Order B-2077");
    } finally { await gw.close(); }
  });

  it("a click on a link named by the value, and the page it opens, follow the value read in this run", async () => {
    const gw = await open({ model: mockModel({ extract: inv }), store: tempStore() });
    try {
      const flow = await gw.flow("ref-click");
      await flow.goto(`${base}/v04.html`);
      await flow.extract("the latest invoice number", latest);
      expect((await flow.do({ action: "click", id: await idOf(gw, "A-1042") })).ok).toBe(true);
      const recipe = await flow.save();
      expect(recipe.steps[2]).toMatchObject({ kind: "click", target: { role: "link", name: "{{saved.s2.invoice}}" }, effect: { kind: "navigate", path: "/order/{{saved.s2.invoice}}" } });
      expect(recipeErrors(recipe)).toBe("");
      st.invoice = "B-2077";
      await gw.run("ref-click");
      expect(await say(gw)).toContain("Order B-2077");
    } finally { await gw.close(); }
  });

  it("elements that share the name a step needs are counted, so the step can say how many match", async () => {
    const gw = await open({ model: mockModel({ extract: inv }), store: tempStore() });
    try {
      await gw.page.setContent('<a href="/a">friends</a> <a href="/b">friends</a> <a href="/c">family</a>');
      expect(await gw.session.resolve({ role: "link", name: "friends" })).toBeNull();
      expect(gw.session.tied).toBe(2);
      expect((await gw.session.resolve({ role: "link", name: "family" }))?.id).toBeGreaterThan(0);
      expect(gw.session.tied).toBe(0);
      expect(await gw.session.resolve({ role: "link", name: "nobody" })).toBeNull();
      expect(gw.session.tied).toBe(0);
    } finally { await gw.close(); }
  });

  it("typed text equal to the whole read value becomes a reference (and the reply says so); inside longer text it stays literal", async () => {
    let text = "A-1042";
    const model = mockModel({
      extract: inv,
      act: req => { const t = pick(pageOf(req.prompt), "filter invoices", ["textbox"]); return { action: "type", id: t!.id, text }; },
    });
    const warned: string[] = [];
    const gw = await open({ model, store: tempStore(), warnings: false, onEvent: e => { if (e.type === "warning") warned.push(e.message); } });
    try {
      const flow = await gw.flow("ref-act");
      await flow.goto(`${base}/v04.html`);
      await flow.extract("the latest invoice number", latest);
      const r = await flow.act("type the invoice into the filter field");
      expect(r.ok).toBe(true);
      expect(r.result).toMatch(/reference: step s3 uses \{\{saved\.s2\.invoice\}\}[\s\S]*literal: true/);
      const recipe = await flow.save();
      expect(recipe.steps[2].text).toBe("{{saved.s2.invoice}}");
      expect(warned.join("\n")).toMatch(/step s3 uses \{\{saved\.s2\.invoice\}\}/);
      Object.assign(st, { invoice: "B-2077" });
      await gw.run("ref-act");
      expect(await say(gw)).toContain("FILTER B-2077");
      // longer text: the value is only text
      Object.assign(st, { invoice: "A-1042" });
      text = "ref A-1042 x";
      const f2 = await gw.flow("ref-long");
      await f2.goto(`${base}/v04.html`);
      await f2.extract("the latest invoice number", latest);
      expect((await f2.act("type the invoice into the filter field")).ok).toBe(true);
      expect((await f2.save()).steps[2].text).toBe("ref A-1042 x");
    } finally { await gw.close(); }
  });

  it("a read that returned nothing fails the step that uses it, naming both steps", async () => {
    const gw = await open({ model: mockModel({ extract: inv }), store: tempStore() });
    try {
      const flow = await gw.flow("ref-none");
      await flow.goto(`${base}/v04.html`);
      await flow.extract("the latest invoice number", latest);
      await flow.do({ action: "type", id: await idOf(gw, "Filter invoices"), text: "%saved.s2.invoice%" });
      const r = await flow.save();
      // the read may fail without stopping the run (optional), so the typing step is the one that finds nothing to use
      gw.store.promote({ ...r, version: 2, steps: r.steps.map(s => (s.id === "s2" ? { ...s, optional: true } : s)) });
      st.empty = true;
      const e: any = await gw.run("ref-none").catch(x => x);
      expect(e).toBeInstanceOf(FlowError);
      expect(e.code).toBe("read_missing");
      expect(e.step).toBe("s3");
      expect(e.message).toMatch(/step s3 .* "invoice", the value step s2 reads/);
      expect(await say(gw)).not.toContain("FILTER");
    } finally { await gw.close(); }
  });
});

describe("0.4: upload in a saved flow", () => {
  const record = async (gw: Ghostwright, name: string, path: string) => {
    const flow = await gw.flow(name, { params: { doc: path } });
    await flow.goto(`${base}/v04.html`);
    const up = await flow.do({ action: "upload", id: await idOf(gw, "Receipt"), files: ["%doc%"] });
    return { flow, up };
  };

  it("records the path as a param, never the file, and replays with another file", async () => {
    const first = file("first.txt", "first receipt");
    const second = file("second.txt", "the second receipt, a longer one");
    const store = tempStore();
    const gw = await open({ store });
    try {
      const { flow, up } = await record(gw, "up", first);
      expect(up.ok).toBe(true);
      await flow.do({ action: "click", id: await idOf(gw, "Send receipt") });
      const recipe = await flow.save();
      expect(recipeErrors(recipe)).toBe("");
      expect(recipe.steps[1]).toMatchObject({ kind: "type", upload: true, text: "{{doc}}", target: { name: "Receipt" } });
      expect(recipe.params).toMatchObject({ properties: { doc: { type: "string" } }, required: ["doc"] });
      // no path and no file content in the saved flow, nor in its traces
      expect(allText(store)).not.toContain(first);
      expect(allText(store)).not.toContain("first receipt");
      expect(uploads).toEqual([{ name: "first.txt", body: "first receipt" }]);

      await gw.goto(`${base}/v04.html`);
      const run = await gw.run("up", { doc: second });
      expect(run.meta.modelCalls).toBe(0);
      expect(uploads[1]).toEqual({ name: "second.txt", body: "the second receipt, a longer one" });
      expect(await say(gw)).toContain("RECEIVED second.txt 32");
    } finally { await gw.close(); }
  });

  it("is refused, saying why: no param, outside the working folder, missing, too big, not a file", async () => {
    const ok = file("ok.txt", "x");
    const gw = await open({ store: tempStore() });
    try {
      await gw.goto(`${base}/v04.html`);
      const flow = await gw.flow("up-bad", { params: { other: "x" } });
      const input = await idOf(gw, "Receipt");
      // a path that is not a param is not kept in a flow
      const lit = await flow.do({ action: "upload", id: input, files: [ok] });
      expect(lit.ok).toBe(false);
      expect(lit.reason).toMatch(/takes the file as an input: give its path as a param/);
      flow.discard();
      // outside the working folder (the system temp folder) unless the option allows it
      const outside = join(tempStore(), "out.txt");
      writeFileSync(outside, "x");
      const gw2 = await open({ store: tempStore() });
      try {
        await gw2.goto(`${base}/v04.html`);
        const f2 = await gw2.flow("up-out", { params: { doc: outside } });
        const r = await f2.do({ action: "upload", id: await idOf(gw2, "Receipt"), files: ["%doc%"] });
        expect(r.ok).toBe(false);
        expect(r.reason).toMatch(/outside the working folder .*allowUploadOutsideCwd/);
        expect(r.reason).toMatch(/nothing was uploaded/);
      } finally { await gw2.close(); }
      const gw3 = await open({ store: tempStore(), allowUploadOutsideCwd: true });
      try {
        await gw3.goto(`${base}/v04.html`);
        const f3 = await gw3.flow("up-out2", { params: { doc: outside } });
        expect((await f3.do({ action: "upload", id: await idOf(gw3, "Receipt"), files: ["%doc%"] })).ok).toBe(true);
        f3.discard();
      } finally { await gw3.close(); }
      // missing, a folder, too big
      for (const [bad, why] of [[join(work, "nope.txt"), /does not exist/], [work, /is not a file/]] as const) {
        const f = await gw.flow("up-x", { params: { doc: bad } });
        const r = await f.do({ action: "upload", id: input, files: ["%doc%"] });
        expect(r.ok).toBe(false);
        expect(r.reason).toMatch(why);
        f.discard();
      }
      const big = join(work, "big.bin");
      writeFileSync(big, "");
      truncateSync(big, 51 * 1024 * 1024);
      const f = await gw.flow("up-big", { params: { doc: big } });
      const r = await f.do({ action: "upload", id: input, files: ["%doc%"] });
      expect(r.ok).toBe(false);
      expect(r.reason).toMatch(/limit is 52428800 \(50 MB\)/);
      f.discard();
      expect(uploads.length).toBe(0); // nothing was sent: the refused files never reached the page
    } finally { await gw.close(); }
  });

  it("a replay refuses a bad path before touching the page, and fails clearly on a changed page", async () => {
    const good = file("good.txt", "good");
    const gw = await open({ store: tempStore() });
    try {
      const { flow, up } = await record(gw, "up-run", good);
      expect(up.ok).toBe(true);
      await flow.save();
      const err = async (params: Record<string, unknown>) => (await gw.run("up-run", params).catch(x => x)) as FlowError;
      for (const [p, why] of [[join(work, "gone.txt"), /does not exist/], [work, /is not a file/], [join(tempStore(), "o.txt"), /does not exist|outside the working folder/]] as const) {
        const e = await err({ doc: p });
        expect(e).toBeInstanceOf(FlowError);
        expect(e.code).toBe("upload_refused");
        expect(e.step).toBe("s2");
        expect(e.message).toMatch(why);
      }
      const big = join(work, "big2.bin");
      writeFileSync(big, "");
      truncateSync(big, 51 * 1024 * 1024);
      expect((await err({ doc: big })).message).toMatch(/50 MB/);
      expect(uploads.length).toBe(0); // nothing reached the server
      // the form was renamed: the file input is not found, never "uploaded" somewhere else
      st.rename = true;
      const e = await err({ doc: good });
      expect(e.code).toBe("site_changed");
      expect(e.message).toMatch(/step s2 .*failed: the element was not found/);
      // the page drops the file: the readback says so
      st.rename = false; st.eat = true;
      const e2 = await err({ doc: good });
      expect(e2.code).toBe("site_changed");
      expect(e2.message).toMatch(/the page's input holds "" after the upload/);
    } finally { await gw.close(); }
  });
});

describe("0.4: download in a saved flow", () => {
  const dlDir = (store: string, name: string) => join(store, "downloads", name);

  it("a click that downloads is waited for and saved, listed with its address; a name taken gets a number", async () => {
    const store = tempStore();
    const gw = await open({ store });
    try {
      await gw.goto(`${base}/v04.html`);
      const flow = await gw.flow("dl-click");
      await flow.goto(`${base}/v04.html`);
      expect((await flow.do({ action: "click", id: await idOf(gw, "Download invoice") })).ok).toBe(true);
      const recipe = await flow.save();
      expect(recipeErrors(recipe)).toBe("");
      expect(recipe.steps[1]).toMatchObject({ kind: "click", download: true });

      const run = await gw.run("dl-click");
      expect(run.meta.modelCalls).toBe(0);
      expect(run.downloads).toEqual([{ path: join(dlDir(store, "dl-click"), "invoice-A-1042.txt"), name: "invoice-A-1042.txt", size: 15, url: `${base}/dl/invoice?no=A-1042` }]);
      expect(readFileSync(run.downloads![0].path, "utf8")).toBe("invoice A-1042\n");
      // again, and with another folder and other data
      const run2 = await gw.run("dl-click");
      expect(run2.downloads![0].name).toBe("invoice-A-1042-1.txt");
      expect(readdirSync(dlDir(store, "dl-click")).sort()).toEqual(["invoice-A-1042-1.txt", "invoice-A-1042.txt"]);
      st.invoice = "B-2077";
      const other = join(tempStore(), "mine");
      const run3 = await gw.run("dl-click", {}, { downloadDir: other });
      expect(run3.downloads![0]).toMatchObject({ path: join(other, "invoice-B-2077.txt"), size: 15 });
      expect(readFileSync(join(other, "invoice-B-2077.txt"), "utf8")).toBe("invoice B-2077\n");
    } finally { await gw.close(); }
  });

  it("a navigation that downloads, to an address built from a value read earlier", async () => {
    const store = tempStore();
    const gw = await open({ model: mockModel({ extract: inv }), store });
    try {
      const flow = await gw.flow("dl-nav");
      await flow.goto(`${base}/v04.html`);
      await flow.extract("the latest invoice number", latest);
      expect((await flow.goto(`${base}/dl/invoice?no=%saved.s2.invoice%`)).ok).toBe(true);
      const recipe = await flow.save();
      expect(recipe.steps[2]).toMatchObject({ kind: "navigate", url: `${base}/dl/invoice?no={{saved.s2.invoice}}`, download: true });
      st.invoice = "B-2077";
      const run = await gw.run("dl-nav");
      expect(run.downloads).toHaveLength(1);
      expect(run.downloads![0]).toMatchObject({ name: "invoice-B-2077.txt", url: `${base}/dl/invoice?no=B-2077` });
      expect(readFileSync(run.downloads![0].path, "utf8")).toBe("invoice B-2077\n");
    } finally { await gw.close(); }
  });

  it("a download that does not finish fails the step and saves nothing; one that never starts fails too", async () => {
    const store = tempStore();
    const gw = await open({ model: mockModel({ extract: inv }), store });
    try {
      const flow = await gw.flow("dl-stall");
      await flow.goto(`${base}/v04.html`);
      expect((await flow.goto(`${base}/dl/invoice?no=A-1042`)).ok).toBe(true);
      const r = await flow.save();
      // the same flow, pointed at a download that stalls
      gw.store.promote({ ...r, version: 2, steps: r.steps.map(s => (s.download ? { ...s, url: `${base}/dl/stall` } : s)) });
      const t0 = Date.now();
      const e: any = await gw.run("dl-stall", {}, { downloadTimeoutMs: 1500 }).catch(x => x);
      expect(e).toBeInstanceOf(FlowError);
      expect(e.code).toBe("download_failed");
      expect(e.step).toBe("s2");
      expect(e.message).toMatch(/did not finish in 2 s; nothing was saved/);
      expect(Date.now() - t0).toBeLessThan(15000);
      expect(existsSync(dlDir(store, "dl-stall")) ? readdirSync(dlDir(store, "dl-stall")) : []).toEqual([]);

      // the link no longer downloads: it opens a page
      const flow2 = await gw.flow("dl-gone");
      await flow2.goto(`${base}/v04.html`);
      await flow2.do({ action: "click", id: await idOf(gw, "Download invoice") });
      await flow2.save();
      st.link = "page";
      const e2: any = await gw.run("dl-gone").catch(x => x);
      expect(e2).toBeInstanceOf(FlowError);
      expect(e2.code).toBe("site_changed");
      expect(e2.message).toMatch(/step s2 .*started no download/);
    } finally { await gw.close(); }
  });

  it("a name that would leave the folder is made safe", async () => {
    const store = tempStore();
    const gw = await open({ store });
    try {
      const flow = await gw.flow("dl-evil");
      await flow.goto(`${base}/v04.html`);
      expect((await flow.goto(`${base}/dl/evil`)).ok).toBe(true);
      await flow.save();
      const run = await gw.run("dl-evil");
      const d = run.downloads![0];
      expect(d.path.startsWith(dlDir(store, "dl-evil") + "/")).toBe(true);
      expect(d.name).not.toMatch(/[\\/]|^\./);
      expect(readFileSync(d.path, "utf8")).toBe("evil\n");
      expect(existsSync(join(store, "evil.txt"))).toBe(false);
      expect(statSync(d.path).size).toBe(d.size);
    } finally { await gw.close(); }
  });
});

describe("0.4: all three in one flow", () => {
  it("reads an invoice number from a table, filters by it, uploads a file, downloads the invoice", async () => {
    const receipt = file("receipt.txt", "paid");
    const store = tempStore();
    st.table = true; // the invoice number is only in the table
    const table = { type: "object", properties: { rows: { type: "array", items: { type: "object", properties: { invoice: { type: "string" }, customer: { type: "string" } }, required: ["invoice", "customer"] } } }, required: ["rows"] };
    const gw = await open({ model: mockModel({ extract: () => ({ rows: [{ invoice: st.invoice, customer: "Ada" }, { invoice: "A-2001", customer: "Bo" }, { invoice: "A-2002", customer: "Cy" }] }) }), store });
    try {
      const flow = await gw.flow("invoice-day", { params: { receipt } });
      await flow.goto(`${base}/v04.html`);
      const rd = await flow.extract("the invoices table", table);
      expect(rd.meta.layer).toBe("css");
      expect(rd.refs).toContain("%saved.s2.rows.0.invoice%");
      expect((await flow.do({ action: "type", id: await idOf(gw, "Filter invoices"), text: "%saved.s2.rows.0.invoice%" })).ok).toBe(true);
      expect((await flow.do({ action: "upload", id: await idOf(gw, "Receipt"), files: ["%receipt%"] })).ok).toBe(true);
      expect((await flow.do({ action: "click", id: await idOf(gw, "Send receipt") })).ok).toBe(true);
      expect((await flow.do({ action: "click", id: await idOf(gw, "Download invoice") })).ok).toBe(true);
      const recipe = await flow.save();
      expect(recipeErrors(recipe)).toBe("");
      expect(recipe.steps.map(s => s.kind)).toEqual(["navigate", "extract", "type", "type", "click", "click"]);

      st.invoice = "B-2077";
      await gw.goto(`${base}/v04.html`);
      const run = await gw.run("invoice-day", { receipt });
      expect(run.meta.modelCalls).toBe(0);
      expect(run.output.rows[0].invoice).toBe("B-2077");
      expect(await say(gw)).toMatch(/FILTER B-2077[\s\S]*RECEIVED receipt.txt 4/);
      expect(run.downloads).toHaveLength(1);
      expect(run.downloads![0].name).toBe("invoice-B-2077.txt");
      expect(readFileSync(run.downloads![0].path, "utf8")).toBe("invoice B-2077\n");
      expect(uploads.at(-1)).toEqual({ name: "receipt.txt", body: "paid" });
    } finally { await gw.close(); }
  });
});
