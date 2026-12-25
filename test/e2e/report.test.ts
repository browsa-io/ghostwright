// The run report: a flow replayed with the report on, a passing and a failing run, on a local page.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildReport } from "../../src/report.js";
import { secret } from "../../src/index.js";
import { startSite } from "../v04-site.js";
import { mockModel } from "../mock-model.js";
import { open, tempStore } from "./helpers.js";
import { connect, whole } from "./mcp-helpers.js";

const EVIL = `<script>alert('t')</script>`;
let srv: Server, base: string, work: string, shown = true;
beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), "gw-report-"));
  srv = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><title>&lt;script&gt;alert('t')&lt;/script&gt; Shop</title><label>Query <input aria-label="Query"></label><p>Headline ${shown ? "<b id=\"h\">&lt;script&gt;alert('t')&lt;/script&gt;</b>" : "gone"}</p>`);
  });
  await new Promise<void>(r => srv.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`;
});
afterAll(() => { srv.close(); rmSync(work, { recursive: true, force: true }); });

describe("run report", () => {
  it("a passing and a failing replay each write one self-contained file", async () => {
    const gw = await open({ model: mockModel({ extract: () => ({ headline: EVIL }) }), store: tempStore() });
    try {
      const flow = await gw.flow("rep", { params: { q: "hello" } });
      await flow.goto(base);
      await flow.do({ action: "type", id: (await gw.observe()).elements.find(e => e.name === "Query")!.id, text: "%q%" });
      expect((await flow.extract("the headline", { type: "object", properties: { headline: { type: "string" } }, required: ["headline"] })).meta.layer).toBe("css");
      await flow.save();

      const ok = join(work, "ok.html"), bad = join(work, "bad.html"), shots = join(work, "shots.html"), fixed = join(work, "fixed.html");
      const r = await gw.run("rep", { q: EVIL }, { report: ok });
      expect(r.report).toBe(ok);
      await gw.run("rep", { q: "a" }, { report: shots, reportShots: true });
      shown = false;
      await expect(gw.run("rep", { q: "a" }, { report: bad, repair: false })).rejects.toMatchObject({ code: "site_changed" });

      // with a model, the same break is repaired and the report says so
      await gw.run("rep", { q: "a" }, { report: fixed });
      const files = Object.fromEntries([["ok", ok], ["bad", bad], ["shots", shots], ["fixed", fixed]].map(([k, p]) => [k, readFileSync(p, "utf8")]));
      for (const html of Object.values(files)) {
        expect(html).not.toMatch(/(src|href)\s*=\s*["']?https?:|<script|<link|url\(|@import/i);
        expect(html).toContain("<!doctype html>");
      }
      // passing: the input, the typed value and the read value are shown, escaped
      expect(files.ok).toContain("&lt;script&gt;alert(&#39;t&#39;)&lt;/script&gt;");
      expect(files.ok).toMatch(/Query/);
      expect(files.ok).toMatch(/headline/i);
      expect(files.ok).not.toContain("data:image");
      // screenshots on: one per step
      expect(files.shots.match(/data:image\/jpeg;base64,/g)!.length).toBe(3 + 0);
      // failing: the error, the step's reason and the page it showed, page title escaped
      expect(files.bad).toContain("site_changed");
      expect(files.bad).toMatch(/headline|nothing|not found/);
      expect(files.bad).toContain("the page showed");
      expect(files.fixed).toContain("repaired by the model");
      expect(files.bad).toContain("&lt;script&gt;alert(&#39;t&#39;)&lt;/script&gt; Shop");
    } finally { await gw.close(); }
  }, 120000);

  it("the MCP server with --reports writes one file per skill call and returns its path", async () => {
    shown = true;
    const store = tempStore();
    const gw = await open({ model: mockModel({ extract: () => ({ headline: EVIL }) }), store });
    try {
      const flow = await gw.flow("rep", { params: { q: "hello" } });
      await flow.goto(base);
      await flow.extract("the headline", { type: "object", properties: { headline: { type: "string" } }, required: ["headline"] });
      await flow.save();
    } finally { await gw.close(); }
    const dir = join(work, "mcp-reports");
    const s = await connect(["--reports", dir], store);
    try {
      const good = await whole(s, "skill_rep", { q: "x" });
      expect(good.json.ok).toBe(true);
      expect(good.json.report.startsWith(dir)).toBe(true);
      expect(readFileSync(good.json.report, "utf8")).toContain("&lt;script&gt;");
      shown = false;
      const bad = await whole(s, "skill_rep", { q: "x" });
      expect(bad.error).toBe(true);
      expect(existsSync(bad.json.report)).toBe(true);
      expect(readFileSync(bad.json.report, "utf8")).toContain("site_changed");
    } finally { await s.close(); }
  }, 120000);

  it("a report that cannot be written is said, and the run is not affected (SDK, CLI, MCP)", async () => {
    shown = true;
    const store = tempStore();
    const gw = await open({ model: mockModel({ extract: () => ({ headline: EVIL }) }), store });
    try {
      const flow = await gw.flow("rep", { params: { q: "hello" } });
      await flow.goto(base);
      await flow.extract("the headline", { type: "object", properties: { headline: { type: "string" } }, required: ["headline"] });
      await flow.save();
      const folder = join(work, "a-folder"), mine = join(work, "mine.html"), linked = join(work, "linked.html");
      mkdirSync(folder); writeFileSync(mine, "<p>not a report</p>"); writeFileSync(join(work, "t.html"), "keep"); symlinkSync(join(work, "t.html"), linked);
      for (const bad of [folder, mine, linked, join(work, "t.html", "under-a-file.html")]) {
        const r = await gw.run("rep", { q: "x" }, { report: bad });
        expect(r.output).toEqual({ headline: EVIL });
        expect(r.report).toBeUndefined();
        expect(r.reportError).toBeTruthy();
      }
      expect(readFileSync(mine, "utf8")).toBe("<p>not a report</p>");
      expect(readFileSync(join(work, "t.html"), "utf8")).toBe("keep");
      // a failed run carries the reason on its error
      shown = false;
      await expect(gw.run("rep", { q: "x" }, { report: mine, repair: false })).rejects.toMatchObject({ code: "site_changed", reportError: expect.stringMatching(/not a Ghostwright report/) });
      shown = true;
    } finally { await gw.close(); }
    // the CLI: the reason on stderr, no "report <path>" line, the exit code of the run
    const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url)), tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
    // asynchronous: the page server is in this process
    const run = (report: string) => new Promise<{ status: number; stderr: string }>(res => execFile(process.execPath, ["--import", tsx, cli, "run", "rep", "q=x", "--store", store, "--report", report], { encoding: "utf8", timeout: 90000 }, (e, _o, stderr) => res({ status: e ? Number((e as { code?: number }).code ?? 1) : 0, stderr })));
    const bad = await run(join(work, "a-folder"));
    expect(bad.status, bad.stderr).toBe(0);
    expect(bad.stderr).toMatch(/report not written: .*folder/);
    expect(bad.stderr).not.toMatch(/^report \//m);
    const good = await run(join(work, "cli.html"));
    expect(good.status, good.stderr).toBe(0);
    expect(good.stderr).toContain(`report ${join(work, "cli.html")}`);
    // MCP: no path, and why; a second server's file name holds its own process id
    const blocked = join(work, "t.html");
    const s = await connect(["--reports", blocked], store);
    try {
      const r = await whole(s, "skill_rep", { q: "x" });
      expect(r.json.ok).toBe(true);
      expect(r.json.report).toBeUndefined();
      expect(typeof r.json.report_error).toBe("string");
    } finally { await s.close(); }
    // a server with a secret and --report-shots writes reports without pictures
    const withSecret = await connect(["--reports", join(work, "mcp-sec"), "--report-shots", "--secret", "tok=GW_TEST_TOKEN@http://localhost"], store);
    try {
      const h = readFileSync((await whole(withSecret, "skill_rep", { q: "x" })).json.report, "utf8");
      expect(h).not.toContain("data:image");
      expect(h).toContain("no screenshots: this run has secrets");
    } finally { await withSecret.close(); }
    const ok = await connect(["--reports", join(work, "mcp-pid")], store);
    try { expect((await whole(ok, "skill_rep", { q: "x" })).json.report).toMatch(/-\d+-1\.html$/); } finally { await ok.close(); }
  }, 180000);

  it("a long unbroken error does not make the page wider than a phone", async () => {
    const f = join(work, "long.html");
    writeFileSync(f, buildReport({ flow: "f", inputs: { k: "v".repeat(800) }, secretNames: [], ms: 1, modelCalls: 0, usd: 0, downloads: [], error: { code: "site_changed", message: "e".repeat(1000), step: "s1" }, steps: [{ id: "s1", kind: "click", name: "n".repeat(600), status: "failed", ms: 1, reason: "r".repeat(1000), page: "p".repeat(1000) }] }));
    const b = await chromium.launch({ channel: "chrome", headless: true });
    try {
      const pg = await b.newPage({ viewport: { width: 390, height: 800 } });
      await pg.goto(pathToFileURL(f).href);
      expect(await pg.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    } finally { await b.close(); }
  }, 60000);
});

describe("run report: secrets", () => {
  const PW = "pa&ss'w0rd<x>";
  const html = (x: string) => x.replace(/[&<>'"]/g, c => `&#${c.charCodeAt(0)};`);
  let echo: Server, url: string;
  let nextLink = true;
  beforeAll(async () => {
    echo = createServer((req, res) => {
      const u = new URL(req.url || "/", "http://x");
      if (u.pathname !== "/echo") res.writeHead(200, { "content-type": "text/html" });
      if (u.pathname === "/login") res.end(`<!doctype html><title>Login</title><form method="post" action="/echo"><label>Password <input type="password" name="pw" aria-label="Password"></label><button type="submit">Sign in</button></form>`);
      else if (u.pathname === "/echo") {
        // the post is answered with a redirect to an address that holds the password, as a careless site would
        let body = ""; req.on("data", c => (body += c)); req.on("end", () => { res.writeHead(302, { location: `/welcome?pw=${encodeURIComponent(new URLSearchParams(body).get("pw") ?? "")}` }); res.end(); });
      } else if (u.pathname === "/welcome") {
        const pw = u.searchParams.get("pw") ?? "";
        res.end(`<!doctype html><title>Welcome ${html(pw)}</title><p>You typed ${html(pw)}</p><input aria-label="Echo" value="${html(pw)}">${nextLink ? '<a href="/done">Continue</a>' : ""}`);
      } else res.end("<!doctype html><title>Done</title><p>done</p>");
    });
    await new Promise<void>(r => echo.listen(0, () => r()));
    url = `http://localhost:${(echo.address() as AddressInfo).port}`;
  });
  afterAll(() => { echo.close(); });

  async function record() {
    nextLink = true;
    const gw = await open({ model: mockModel(), store: tempStore(), secrets: { pw: secret(PW, { origins: ["localhost"] }) } });
    const flow = await gw.flow("login");
    await flow.goto(`${url}/login`);
    for (const a of ["type %pw% into the password field", "click the sign in button", "click the continue link"]) { const r = await flow.act(a); expect(r.ok, JSON.stringify(r).slice(0, 400)).toBe(true); }
    await flow.save();
    return gw;
  }
  const leaks = (h: string) => [PW, html(PW), "pa&amp;ss&#39;w0rd", "ss'w0rd", "ss%27w0rd", "pa%26ss", encodeURIComponent(PW)].filter(x => h.includes(x));

  it("a secret echoed in a page title, an input's value and the address never reaches the file, and is named as declared", async () => {
    const gw = await record();
    try {
      nextLink = false; // the next step fails on the page that echoes the secret
      const f = join(work, "sec-fail.html");
      await expect(gw.run("login", {}, { report: f, repair: false })).rejects.toMatchObject({ code: "site_changed" });
      const h = readFileSync(f, "utf8");
      expect(leaks(h)).toEqual([]);
      expect(h).toContain("the page showed");
      expect(h).toContain("%pw%");
      expect(h).not.toContain("%PW%");
      expect(h).toContain("<style>");
      expect(h).toContain('<div class="sum">');
    } finally { await gw.close(); }
  }, 120000);
});

describe("run report: screenshots and secrets", () => {
  const PW = "k3y-Shown-By-The-Page-77";
  let page: Server, u: string;
  beforeAll(async () => {
    page = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      const link = '<a href="/next">Continue</a>';
      if (req.url === "/frame") res.end(`<!doctype html><title>Frame</title><iframe srcdoc="your key: ${PW}" width="400" height="60"></iframe>${link}`);
      else if (req.url === "/canvas") res.end(`<!doctype html><title>Canvas</title><canvas id="c" width="400" height="60"></canvas><script>document.getElementById("c").getContext("2d").fillText("your key: ${PW}", 10, 30)</script>${link}`);
      else if (req.url === "/next") res.end("<!doctype html><title>Next</title><p>next</p>");
      else res.end(`<!doctype html><title>Plain</title><p>nothing here</p>${link}`);
    });
    await new Promise<void>(r => page.listen(0, () => r()));
    u = `http://localhost:${(page.address() as AddressInfo).port}`;
  });
  afterAll(() => { page.close(); });

  async function report(path: string, secrets: Record<string, ReturnType<typeof secret>>) {
    const gw = await open({ model: mockModel(), store: tempStore(), secrets });
    try {
      const flow = await gw.flow("shots");
      await flow.goto(`${u}${path}`);
      expect((await flow.act("click the continue link")).ok).toBe(true);
      await flow.save();
      const f = join(work, `shots-${path.slice(1) || "plain"}-${Object.keys(secrets).length}.html`);
      await gw.run("shots", {}, { report: f, reportShots: true });
      return readFileSync(f, "utf8");
    } finally { await gw.close(); }
  }
  for (const path of ["/frame", "/canvas", "/plain"]) {
    it(`a run with a declared secret takes no picture, whatever the page ${path === "/plain" ? "(never shows it)" : "shows (" + path.slice(1) + ")"}`, async () => {
      const h = await report(path, { apikey: secret(PW, { origins: ["localhost"] }) });
      expect(h).not.toContain("data:image");
      expect(h).not.toContain(PW);
      expect(h).toContain("no screenshots: this run has secrets");
    }, 120000);
  }
  it("a run with no secret keeps its pictures", async () => {
    const h = await report("/plain", {});
    expect(h.match(/data:image\/jpeg/g)!.length).toBe(2);
    expect(h).not.toContain("this run has secrets");
  }, 120000);
});

describe("run report: upload and download rows", () => {
  it("an upload step is an upload row; a download step names the file it saved", async () => {
    const site = await startSite();
    const dir = mkdtempSync(join(process.cwd(), ".gw05-"));
    const doc = join(dir, "doc.txt");
    writeFileSync(doc, "receipt");
    const gw = await open({ store: tempStore() });
    try {
      const id = async (n: string) => (await gw.observe()).elements.find(e => e.name === n)!.id;
      await gw.goto(`${site.base}/v04.html`);
      const flow = await gw.flow("updown", { params: { doc } });
      await flow.goto(`${site.base}/v04.html`);
      expect((await flow.do({ action: "upload", id: await id("Receipt"), files: ["%doc%"] })).ok).toBe(true);
      expect((await flow.do({ action: "click", id: await id("Download invoice"), download: true })).ok).toBe(true);
      await flow.save();
      const f = join(dir, "r.html");
      await gw.run("updown", { doc }, { report: f, downloadDir: join(dir, "dl") });
      const h = readFileSync(f, "utf8");
      expect(h).toMatch(/\d\. upload<\/span>/);
      expect(h).not.toMatch(/\d\. type<\/span>/);
      expect(h).toContain("saved: <code>invoice-A-1042.txt</code>");
    } finally { await gw.close(); await site.close(); rmSync(dir, { recursive: true, force: true }); }
  }, 120000);
});
