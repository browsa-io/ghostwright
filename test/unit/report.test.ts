import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MARKER, buildReport, preview, scrubReport, writeReport, type ReportData } from "../../src/report.js";
import { Secrets, secret } from "../../src/secrets.js";

const base: ReportData = { flow: "f", version: 2, inputs: { q: "laptop" }, secretNames: [], ms: 1234, modelCalls: 0, usd: 0, downloads: [], steps: [{ id: "s1", kind: "navigate", name: "open", value: "http://x.test/", status: "ok", layer: "replay", ms: 50 }] };

describe("run report: the HTML builder", () => {
  it("escapes everything that came from a page or an input", () => {
    const evil = `<script>alert("x")</script>`;
    const html = buildReport({ ...base, flow: evil, inputs: { [evil]: evil }, steps: [{ id: "s1", kind: "extract", name: evil, value: evil, status: "failed", ms: 1, reason: evil, page: evil, returned: { t: evil } }] });
    expect(html).not.toContain("<script");
    expect(html).toContain("&lt;script&gt;");
  });
  it("shows secret names, never values, and adds nothing external", () => {
    const html = buildReport({ ...base, secretNames: ["login"], steps: [{ id: "s2", kind: "type", name: "Password", value: "%login:password%", status: "ok", ms: 5 }] });
    expect(html).toContain("%login%");
    expect(html).toContain("%login:password%");
    expect(html).not.toMatch(/(src|href)\s*=\s*["']?https?:|<link|<script|url\(/i);
  });
  it("shows the error and a failed step's reason and page", () => {
    const html = buildReport({ ...base, error: { code: "site_changed", message: "step s3 failed" }, steps: [{ id: "s3", kind: "click", name: "Buy", status: "failed", ms: 7, reason: "the element was not found", page: "http://x.test/\nShop" }] });
    expect(html).toContain("site_changed: step s3 failed");
    expect(html).toContain("the element was not found");
    expect(html).toContain("Shop");
    expect(html).toContain("failed");
  });
  it("the top line names the failed step as its row does, with the reason once; a screenshot is closed unless the step failed", () => {
    const html = buildReport({ ...base, error: { code: "site_changed", message: "step s2 (select [5] \"$45\") failed: failed: no option", step: "s2" }, steps: [
      { id: "s1", kind: "navigate", name: "http://x.test/", status: "ok", ms: 1, shot: "AA" },
      { id: "s2", kind: "select", name: "Pick tier", value: "$77", status: "failed", ms: 2, reason: "no option \"$77\"", shot: "BB" }] });
    expect(html).toContain("site_changed: step 2, select Pick tier: no option &quot;$77&quot;");
    expect(html).not.toContain("failed: failed");
    expect(html.match(/<details open>/g)!.length).toBe(1);
    expect(html.match(/<details>/g)!.length).toBe(1);
  });
  it("marks a repaired step and a step with a screenshot", () => {
    const html = buildReport({ ...base, modelCalls: 1, usd: 0.0012, steps: [{ id: "s1", kind: "click", status: "repaired", ms: 9, reason: "gone", shot: "AAAA" }] });
    expect(html).toContain("repaired by the model");
    expect(html).toContain("data:image/jpeg;base64,AAAA");
    expect(html).toContain("$0.0012");
  });
  it("cuts a long list and says how many there are", () => {
    const p = preview({ items: Array.from({ length: 50 }, (_, i) => `row${i}`) });
    expect(p).toContain("row9");
    expect(p).not.toContain("row10");
    expect(p).toContain("40 more, 50 in all");
    expect(preview("x".repeat(9000)).length).toBeLessThan(3100);
  });
});

describe("run report: secrets are scrubbed as values, then escaped", () => {
  const origins = { origins: ["localhost"] };
  for (const pw of ["div", "sty", "iv>", "pa&ss'w0rd<x>"]) {
    it(`secret ${JSON.stringify(pw)}: gone from every text in every form, the report still parses`, () => {
      const sec = new Secrets({ pw: secret(pw, origins) });
      const esc = (x: string) => x.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
      const echo = `Welcome ${pw} and ${encodeURIComponent(pw)}`;
      const d: ReportData = { ...base, flow: `flow ${pw}`, inputs: { who: pw }, secretNames: ["pw"], error: { code: "site_changed", message: `failed on ${echo}`, step: "s2" }, downloads: [{ name: `f-${pw}.txt`, size: 1 }], steps: [
        { id: "s1", kind: "type", name: `Password ${pw}`, value: `${pw}`, status: "ok", ms: 1 },
        { id: "s2", kind: "click", name: "Go", status: "failed", ms: 2, reason: echo, page: `http://x.test/?pw=${encodeURIComponent(pw)}\n${echo}\n[3] textbox "Pass" value "${pw}"`, returned: { t: echo }, shot: "AAAA" }] };
      const html = buildReport(scrubReport(d, t => sec.scrub(t)));
      // a short secret is also in the page's own markup, so the texts that held it are checked; a long one, the whole file
      for (const form of [pw, esc(pw), encodeURIComponent(pw)]) {
        if (pw.length > 5) expect(html.includes(form), form).toBe(false);
        for (const around of [`flow ${form}`, `Password ${form}`, `Welcome ${form}`, `f-${form}.txt`, `who</dt><dd><code>who</code> = <code>${form}`]) expect(html.includes(around), around).toBe(false);
      }
      // the page's own tags are intact
      expect(html).toContain("<style>");
      expect(html).toContain('<div class="sum">');
      expect(html).toContain("</style>");
      expect(html.match(/<section/g)!.length).toBe(2);
      expect(html).toContain("data:image/jpeg;base64,AAAA");
      expect(html).toContain("%pw%");
    });
  }
});

describe("run report: the file", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "gw-rf-"));
  it("replaces a report of ours, never a file that is not one", () => {
    const d = dir(), f = join(d, "r.html");
    expect(writeReport(f, buildReport(base))).toBeUndefined();
    expect(writeReport(f, buildReport({ ...base, flow: "second" }))).toBeUndefined();
    expect(readFileSync(f, "utf8")).toContain("second");
    const other = join(d, "notes.html");
    writeFileSync(other, "<html>mine</html>");
    expect(writeReport(other, buildReport(base))).toMatch(/not a Ghostwright report/);
    expect(readFileSync(other, "utf8")).toBe("<html>mine</html>");
    // the marker must be where we write it: a page that only mentions it is not ours
    const quoting = join(d, "quoting.html");
    writeFileSync(quoting, `<!doctype html><body><pre>${MARKER}</pre></body>`);
    expect(writeReport(quoting, buildReport(base))).toMatch(/not a Ghostwright report/);
    expect(readFileSync(quoting, "utf8")).toContain("<pre>");
  });
  it("refuses a symbolic link, a folder and a path under a file, saying why", () => {
    const d = dir(), target = join(d, "t.html");
    writeFileSync(target, "keep");
    symlinkSync(target, join(d, "link.html"));
    expect(writeReport(join(d, "link.html"), "x")).toMatch(/symbolic link/);
    expect(readFileSync(target, "utf8")).toBe("keep");
    mkdirSync(join(d, "sub"));
    expect(writeReport(join(d, "sub"), "x")).toMatch(/folder/);
    expect(writeReport(join(target, "r.html"), "x")).toBeTruthy();
    expect(existsSync(join(target, "r.html"))).toBe(false);
  });
});

describe("run report: long unbroken text", () => {
  it("every text container wraps (the page sets overflow-wrap on the body)", () => {
    const html = buildReport({ ...base, error: { code: "x", message: "a".repeat(1000) } });
    expect(html).toMatch(/body\{overflow-wrap:anywhere/);
    expect(html).toMatch(/pre\{[^}]*overflow-wrap:anywhere/);
  });
});
