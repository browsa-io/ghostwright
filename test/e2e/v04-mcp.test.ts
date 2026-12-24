// 0.4 through `ghostwright mcp` over real stdio, no model: read values used later, upload, download.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startSite, type Site } from "../v04-site.js";
import { tempStore } from "./helpers.js";
import { connect, whole } from "./mcp-helpers.js";

let site: Site, work: string;
beforeAll(async () => { site = await startSite(); work = mkdtempSync(join(process.cwd(), ".gw04m-")); });
afterAll(async () => { await site.close(); rmSync(work, { recursive: true, force: true }); });
beforeEach(() => site.reset());

describe("ghostwright mcp 0.4", () => {
  it("learns read -> filter -> upload -> download once; the skill replays it with this run's data and lists the file", async () => {
    const doc = join(work, "receipt.txt");
    writeFileSync(doc, "paid");
    const downloads = tempStore();
    const s = await connect(["--downloads", downloads]);
    site.st.table = true;
    try {
      expect((await whole(s, "learn", { name: "invoice-day", description: "Filter by the first invoice, send a receipt, download the invoice", params: { receipt: doc } })).error).toBe(false);
      const open = await s.call("open", { url: `${site.base}/v04.html` });
      expect(open.error).toBe(false);
      const read = await s.call("read", { what: "the first invoice number", schema: { type: "object", properties: { invoice: { type: "string" } }, required: ["invoice"] }, answer: { invoice: "A-1042" } });
      expect(read.error, read.text).toBe(false);
      expect(read.json.refs).toEqual(["%saved.s3.invoice%".replace("s3", read.json.refs[0].split(".")[1])]);
      const ref = read.json.refs[0];
      expect((await s.call("do", { action: "type", id: s.id(open.text, "Filter invoices"), text: `${ref}` })).error).toBe(false);
      expect((await s.call("do", { action: "upload", id: s.id(open.text, "Receipt"), path: "%receipt%" })).error).toBe(false);
      expect((await s.call("do", { action: "click", id: s.id(open.text, "Send receipt") })).error).toBe(false);
      expect((await s.call("do", { action: "click", id: s.id(open.text, "Download invoice") })).error).toBe(false);
      const saved = await s.call("save");
      expect(saved.json.saved).toBe("skill_invoice-day");
      expect(saved.json.warnings).toEqual([]);

      const skill = (await s.c.listTools()).tools.find(t => t.name === "skill_invoice-day")!;
      expect(skill.inputSchema).toMatchObject({ properties: { receipt: { type: "string", format: "file-path", description: expect.stringMatching(/path of a file to upload/) } }, required: ["receipt"] });
      expect(skill.description).toMatch(/downloads files/);

      // another day's data
      site.st.invoice = "B-2077";
      site.uploads.length = 0;
      const other = join(work, "other.txt");
      writeFileSync(other, "paid twice");
      const run = await whole(s, "skill_invoice-day", { receipt: other });
      expect(run.error, run.text).toBe(false);
      expect(run.json.ok).toBe(true);
      expect(run.json.modelCalls).toBe(0);
      expect(run.json.downloads).toHaveLength(1);
      expect(run.json.downloads[0]).toMatchObject({ name: "invoice-B-2077.txt", size: 15, url: `${site.base}/dl/invoice?no=B-2077` });
      expect(run.json.downloads[0].path.startsWith(downloads)).toBe(true);
      expect(readFileSync(run.json.downloads[0].path, "utf8")).toBe("invoice B-2077\n");
      expect(site.uploads).toEqual([{ name: "other.txt", body: "paid twice" }]);

      // a path outside the working folder is refused by the skill, and nothing is uploaded
      const outside = join(tempStore(), "x.txt");
      writeFileSync(outside, "x");
      site.uploads.length = 0;
      const bad = await s.call("skill_invoice-day", { receipt: outside });
      expect(bad.error).toBe(true);
      expect(bad.json).toMatchObject({ ok: false, code: "upload_refused" });
      expect(bad.json.reason).toMatch(/outside the working folder .*--allow-upload-outside-cwd|allowUploadOutsideCwd/);
      expect(site.uploads).toEqual([]);
    } finally { await s.close(); }
  });

  it("upload while learning: outside the working folder is refused unless the server allows it; a literal path is refused", async () => {
    const outside = join(tempStore(), "o.txt");
    writeFileSync(outside, "o");
    const s = await connect();
    try {
      await whole(s, "learn", { name: "up", description: "x", params: { f: outside } });
      const open = await s.call("open", { url: `${site.base}/v04.html` });
      const r = await s.call("do", { action: "upload", id: s.id(open.text, "Receipt"), path: "%f%" });
      expect(r.error).toBe(true);
      expect(r.text).toMatch(/outside the working folder/);
      expect(r.text).toMatch(/nothing was uploaded/);
      const lit = await s.call("do", { action: "upload", id: s.id(open.text, "Receipt"), path: join(work, "x.txt") });
      expect(lit.error).toBe(true);
      expect(lit.text).toMatch(/does not exist|give its path as a param/);
      await s.call("discard");
    } finally { await s.close(); }
    const s2 = await connect(["--allow-upload-outside-cwd"]);
    try {
      await whole(s2, "learn", { name: "up", description: "x", params: { f: outside } });
      const open = await s2.call("open", { url: `${site.base}/v04.html` });
      expect((await s2.call("do", { action: "upload", id: s2.id(open.text, "Receipt"), path: "%f%" })).error).toBe(false);
    } finally { await s2.close(); }
  });

  it("a read that did not compile has no value for a later step: the skill names both steps and does not type", async () => {
    const s = await connect();
    site.st.table = true;
    try {
      await whole(s, "learn", { name: "needs-you", description: "x", params: {} });
      const open = await s.call("open", { url: `${site.base}/v04.html` });
      // the number inside an invoice code is on the page, but not as an element of its own: it cannot compile
      const read = await s.call("read", { what: "the second invoice's number", schema: { type: "object", properties: { heading: { type: "number" } }, required: ["heading"] }, answer: { heading: 2001 } });
      expect(read.error, read.text).toBe(false);
      expect(read.json.compiled).toBe(false);
      const ref = read.json.refs[0];
      expect((await s.call("do", { action: "type", id: s.id(open.text, "Filter invoices"), text: ref })).error).toBe(false);
      expect((await s.call("save")).json.saved).toBe("skill_needs-you");
      const run = await s.call("skill_needs-you");
      expect(run.error).toBe(true);
      expect(run.json).toMatchObject({ ok: false, code: "read_missing", step: "s3" });
      expect(run.json.reason).toMatch(/step s3 .* uses "heading", the value step s2 reads, but that read did not compile and needs you/);
      expect(run.json.view).not.toContain("FILTER");
    } finally { await s.close(); }
  });
});
