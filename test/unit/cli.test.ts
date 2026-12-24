import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const run = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", cli, ...args], { encoding: "utf8", env: { ...process.env, GHOSTWRIGHT_MODEL: "" }, timeout: 30000 });

describe("cli", () => {
  it("lists the extract playground in its help", () => {
    const r = run("--help");
    expect(r.stdout).toMatch(/ghostwright extract <url\|file> "<what>"/);
  });
  it("prints its version", () => {
    const r = run("--version");
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    expect(r.stdout).not.toMatch(/ghostwright list/);
  });
  it("init writes the quickstart, says how to run it, and never overwrites", () => {
    const dir = mkdtempSync(join(tmpdir(), "gw-init-"));
    const r = spawnSync(process.execPath, ["--import", TSX, cli, "init"], { encoding: "utf8", cwd: dir, timeout: 30000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/OPENAI_API_KEY=sk-\.\.\. node quickstart\.mjs/);
    expect(readFileSync(join(dir, "quickstart.mjs"), "utf8")).toContain('from "ghostwright"');
    const again = spawnSync(process.execPath, ["--import", TSX, cli, "init"], { encoding: "utf8", cwd: dir, timeout: 30000 });
    expect(again.status).toBe(1);
    expect(again.stderr).toMatch(/already there/);
  });
  it("a missing model key is said once, before any browser starts", async () => {
    const { Ghostwright } = await import("../../src/index.js");
    const keep = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      let opened = false;
      const browser = { kind: "local" as const, async open(): Promise<never> { opened = true; throw new Error("the browser was started"); } };
      const e: any = await Ghostwright.create({ model: "openai/gpt-5.6-luna", browser }).catch(x => x);
      expect(e.code).toBe("model_key_missing");
      expect(e.message).toBe("No API key for openai/gpt-5.6-luna: set OPENAI_API_KEY in the environment, or pass modelApiKey to Ghostwright.create(). Nothing was started.");
      expect(opened).toBe(false);
    } finally { if (keep !== undefined) process.env.OPENAI_API_KEY = keep; }
  });
  it("asks for a model before opening a browser", () => {
    const r = run("extract", "https://example.com", "the title");
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/extract needs a model/);
  });
  it("view of something that is not an address exits 1 with a message", () => {
    const r = run("view", "notaurl");
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/full address starting with http/);
  });
  it("bad startup options fail with a message: --secret with no value or a value, --reply-ms abc, --allow-domain with a scheme", () => {
    for (const [args, re] of [
      [["mcp", "--secret"], /--secret needs a value/],
      [["mcp", "--secret", "pw"], /expected name=ENV_VAR@/],
      [["mcp", "--reply-ms", "abc"], /--reply-ms needs a whole number/],
      [["mcp", "--allow-domain", "https://a.test"], /--allow-domain/],
      [["run", "x", "--secret", "pw"], /expected name=ENV_VAR@/],
      [["mcp", "--allow-domains", "x"], /unknown option --allow-domains/],
      [["mcp", "--secret=pw=VAR@notaurl"], /not an origin/],
      [["mcp", "--secret=pw=VAR@https://a.test/path"], /not an origin/],
      [["mcp", "--allow-domain=https://a.test"], /--allow-domain/],
      [["mcp", "--reply-ms=abc"], /--reply-ms needs a whole number/],
      [["list", "--bogus"], /unknown option --bogus/],
      [["view", "https://a.test", "--hedaed"], /unknown option --hedaed/],
      [["mcp", "extra"], /mcp takes no arguments/],
      [["list", "extra"], /list takes no arguments/],
      [["list", "--secret=pw=VAR@https://a.test"], /--secret works with run and mcp only/],
    ] as [string[], RegExp][]) {
      const r = run(...args);
      expect(r.status, args.join(" ")).toBe(1);
      expect(r.stderr, args.join(" ")).toMatch(re);
    }
  });
  it("--option=value works like --option value; the help lists --reply-ms and --headed for mcp", () => {
    const dir = mkdtempSync(join(tmpdir(), "gw-eq-"));
    expect(run("list", `--store=${join(dir, "s")}`).stdout).toMatch(/no flows in .*s$/m);
    const h = run("mcp", "--help").stdout;
    expect(h).toMatch(/--reply-ms/);
    expect(h).toMatch(/--headed/);
  });
  it("run takes --secret like mcp (the flow is looked up after the option is accepted)", () => {
    const dir = mkdtempSync(join(tmpdir(), "gw-run-"));
    const r = spawnSync(process.execPath, ["--import", TSX, cli, "run", "nothing", "--secret", "pw=SOME_VAR@https://a.test", "--store", join(dir, "s")], { encoding: "utf8", env: { ...process.env, GHOSTWRIGHT_MODEL: "" }, timeout: 60000 });
    expect(r.stderr).toMatch(/no saved flow "nothing"/);
  });
});
