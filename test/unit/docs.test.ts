// The API reference is written from the types: it must match the source it was written from.
import { existsSync, readFileSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { render } from "../../scripts/api-docs.mjs";

describe("docs", () => {
  it("docs/api.md is up to date with the exported types (npm run docs)", () => {
    expect(readFileSync(new URL("../../docs/api.md", import.meta.url), "utf8").replace(/\r\n/g, "\n")).toBe(render());
  }, 60_000);

  it("the README quickstart and the landing page show the script init writes, verbatim", () => {
    const quick = readFileSync(new URL("../../examples/quickstart.mjs", import.meta.url), "utf8").trimEnd();
    expect(readFileSync(new URL("../../README.md", import.meta.url), "utf8").replace(/\r\n/g, "\n")).toContain("```js\n" + quick.replace(/\r\n/g, "\n") + "\n```");
    const page = new URL("../../../../apps/agents-landing/ghostwright.html", import.meta.url);
    if (!existsSync(page)) return; // the page lives outside the public repository
    const esc = quick.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    expect(readFileSync(page, "utf8")).toContain(esc);
  });

  it("SKILL.md is short and every ghostwright command in it exists in the CLI help", async () => {
    const skill = readFileSync(new URL("../../SKILL.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    expect(skill.split("\n").length).toBeLessThan(80);
    const { spawnSync } = await import("node:child_process");
    const { createRequire } = await import("node:module");
    const { fileURLToPath, pathToFileURL } = await import("node:url");
    const help = spawnSync(process.execPath, ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href, fileURLToPath(new URL("../../src/cli.ts", import.meta.url)), "--help"], { encoding: "utf8" }).stdout;
    const cmds = [...skill.matchAll(/^(?:npx )?ghostwright ([a-z]+)([^\n]*)/gm)];
    expect(cmds.length).toBeGreaterThanOrEqual(4);
    for (const [, sub, rest] of cmds) {
      expect(help, sub).toMatch(new RegExp(`^  ghostwright ${sub}\\b`, "m"));
      for (const flag of rest.match(/--[a-z-]+/g) || []) expect(help, flag).toContain(flag);
    }
    expect(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).toContain('"SKILL.md"');
  }, 60_000);

  it("every guide the index links to exists, and links inside the docs resolve", () => {
    const dir = new URL("../../docs/", import.meta.url);
    for (const f of ["README.md", "record-replay.md", "secrets.md", "browsers.md", "safety.md", "recipe-format.md", "api.md", "mcp.md"]) {
      const text = readFileSync(new URL(f, dir), "utf8");
      for (const m of text.matchAll(/\]\((?!https?:|#)([^)#]+)(#[^)]*)?\)/g)) {
        expect(() => statSync(new URL(m[1], new URL(f, dir))), `${f} links to ${m[1]}`).not.toThrow();
      }
    }
  });
});
