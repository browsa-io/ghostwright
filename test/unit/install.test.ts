import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { install } from "../../src/install.js";

const tmp = () => mkdtempSync(join(tmpdir(), "gw-inst-"));
const rd = (d: string, f: string) => readFileSync(join(d, f), "utf8");
const ARGS = ["-y", "ghostwright", "mcp", "--store", ".ghostwright"];
const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));

describe("mcp install", () => {
  it("carries --downloads and --allow-upload-outside-cwd into the entry", () => {
    const cwd = tmp(), home = tmp();
    expect(install({ cwd, home, client: "claude-code", downloads: "files", uploadOutside: true }).code).toBe(0);
    expect(JSON.parse(rd(cwd, ".mcp.json")).mcpServers.ghostwright.args).toEqual([...ARGS, "--downloads", "files", "--allow-upload-outside-cwd"]);
  });

  it("carries --reports and --report-shots into the entry", () => {
    const cwd = tmp(), home = tmp();
    expect(install({ cwd, home, client: "claude-code", reports: "runs", reportShots: true }).code).toBe(0);
    expect(JSON.parse(rd(cwd, ".mcp.json")).mcpServers.ghostwright.args).toEqual([...ARGS, "--reports", "runs", "--report-shots"]);
  });

  it("fresh folder: writes each client's file in its own shape", () => {
    const cwd = tmp(), home = tmp();
    const r = install({ cwd, home, client: "claude-code" });
    expect(r.code).toBe(0);
    expect(r.out).toEqual(["wrote .mcp.json (Claude Code)"]);
    expect(JSON.parse(rd(cwd, ".mcp.json"))).toEqual({ mcpServers: { ghostwright: { command: "npx", args: ARGS } } });
    for (const c of ["cursor", "vscode", "codex"]) expect(install({ cwd, home, client: c }).code).toBe(0);
    expect(JSON.parse(rd(cwd, ".cursor/mcp.json"))).toEqual({ mcpServers: { ghostwright: { type: "stdio", command: "npx", args: ARGS } } });
    expect(JSON.parse(rd(cwd, ".vscode/mcp.json"))).toEqual({ servers: { ghostwright: { type: "stdio", command: "npx", args: ARGS } } });
    expect(rd(cwd, ".codex/config.toml")).toBe(`[mcp_servers.ghostwright]\ncommand = "npx"\nargs = ["-y", "ghostwright", "mcp", "--store", ".ghostwright"]\n`);
    expect(existsSync(join(home, ".mcp.json"))).toBe(false);
  });
  it("merges: keeps other servers, keys and indentation; codex keeps its settings", () => {
    const cwd = tmp(), home = tmp();
    writeFileSync(join(cwd, ".mcp.json"), `{\n    "other": 1,\n    "mcpServers": { "a": { "command": "x" } }\n}\n`);
    expect(install({ cwd, home, client: "claude-code" }).code).toBe(0);
    const t = rd(cwd, ".mcp.json");
    expect(JSON.parse(t)).toEqual({ other: 1, mcpServers: { a: { command: "x" }, ghostwright: { command: "npx", args: ARGS } } });
    expect(t).toMatch(/^ {4}"other"/m);
    mkdirSync(join(cwd, ".codex"));
    writeFileSync(join(cwd, ".codex/config.toml"), `model = "x"\n\n[mcp_servers.a]\ncommand = "y"\n`);
    install({ cwd, home, client: "codex" });
    expect(rd(cwd, ".codex/config.toml")).toBe(`model = "x"\n\n[mcp_servers.a]\ncommand = "y"\n\n[mcp_servers.ghostwright]\ncommand = "npx"\nargs = ["-y", "ghostwright", "mcp", "--store", ".ghostwright"]\n`);
  });
  it("already installed is a no-op (same bytes, said so); a changed entry is updated", () => {
    const cwd = tmp(), home = tmp();
    for (const c of ["claude-code", "codex"]) {
      install({ cwd, home, client: c });
      const f = c === "codex" ? ".codex/config.toml" : ".mcp.json", before = rd(cwd, f);
      const r = install({ cwd, home, client: c });
      expect(r.out[0]).toMatch(/already installed/);
      expect(rd(cwd, f)).toBe(before);
    }
    install({ cwd, home, client: "claude-code", store: "flows" });
    expect(JSON.parse(rd(cwd, ".mcp.json")).mcpServers.ghostwright.args).toContain("flows");
    writeFileSync(join(cwd, ".codex/config.toml"), `[mcp_servers.ghostwright]\ncommand = "other"\n`);
    const r = install({ cwd, home, client: "codex" });
    expect(r.code).toBe(1);
    expect(rd(cwd, ".codex/config.toml")).toBe(`[mcp_servers.ghostwright]\ncommand = "other"\n`);
  });
  it("a file that does not parse is refused and left as it was", () => {
    const cwd = tmp(), home = tmp();
    writeFileSync(join(cwd, ".mcp.json"), "{ nope");
    const r = install({ cwd, home, client: "claude-code" });
    expect(r.code).toBe(1);
    expect(r.err[0]).toMatch(/^\.mcp\.json is not valid JSON/);
    expect(rd(cwd, ".mcp.json")).toBe("{ nope");
  });
  it("--print writes nothing", () => {
    const cwd = tmp(), home = tmp();
    const r = install({ cwd, home, client: "cursor", print: true });
    expect(r.out.join("\n")).toMatch(/would write \.cursor\/mcp\.json[\s\S]*"mcpServers"/);
    expect(existsSync(join(cwd, ".cursor"))).toBe(false);
  });
  it("options are carried: store, secret (the variable's name), allow-domain", () => {
    const cwd = tmp(), home = tmp();
    install({ cwd, home, client: "claude-code", store: "s", secrets: ["pw=PW_VAR@https://a.test"], domains: ["a.test"] });
    expect(JSON.parse(rd(cwd, ".mcp.json")).mcpServers.ghostwright.args).toEqual(["-y", "ghostwright", "mcp", "--store", "s", "--secret", "pw=PW_VAR@https://a.test", "--allow-domain", "a.test"]);
    expect(() => install({ cwd, home, client: "cursor", secrets: ["pw"] })).toThrow(/expected name=ENV_VAR@/);
  });
  it("no --client: writes for the clients found (folder or home), none found prints every entry", () => {
    const cwd = tmp(), home = tmp();
    const none = install({ cwd, home });
    expect(none.code).toBe(0);
    expect(none.out.join("\n")).toMatch(/No coding agent found[\s\S]*Cursor[\s\S]*VS Code[\s\S]*Codex/);
    expect(existsSync(join(cwd, ".cursor"))).toBe(false);
    mkdirSync(join(cwd, ".vscode"));
    mkdirSync(join(home, ".codex"));
    const r = install({ cwd, home });
    expect(r.out).toEqual(["wrote .vscode/mcp.json (VS Code)", "wrote .codex/config.toml (Codex)"]);
    expect(existsSync(join(cwd, ".mcp.json"))).toBe(false);
  });
  it("user scope: Cursor and Codex files in the home folder; others say what to run", () => {
    const cwd = tmp(), home = tmp();
    expect(install({ cwd, home, client: "cursor", scope: "user" }).code).toBe(0);
    expect(existsSync(join(home, ".cursor/mcp.json"))).toBe(true);
    expect(existsSync(join(cwd, ".cursor"))).toBe(false);
    const r = install({ cwd, home, client: "claude-code", scope: "user" });
    expect(r.code).toBe(1);
    expect(r.err[0]).toMatch(/claude mcp add --scope user/);
    expect(install({ cwd, home, scope: "bogus" }).code).toBe(1);
  });
  it("the command line: --print shows the entry and writes nothing; bad options exit 1", () => {
    const run = (...a: string[]) => spawnSync(process.execPath, ["--import", "tsx", cli, ...a], { encoding: "utf8", timeout: 30000 });
    const r = run("mcp", "install", "--client", "codex", "--print", "--store", "s");
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/would write \.codex\/config\.toml[\s\S]*"--store", "s"/);
    expect(existsSync(fileURLToPath(new URL("../../.codex", import.meta.url)))).toBe(false);
    expect(run("mcp", "--print").status).toBe(1);
    expect(run("mcp", "install", "--client", "nope").stderr).toMatch(/--client is one of/);
    expect(run("mcp", "--help").stdout).toMatch(/mcp install/);
  });
  it("several clients in one call: each file is written; one unknown name writes nothing", () => {
    const cwd = tmp(), home = tmp();
    expect(install({ cwd, home, client: "cursor,vscode" }).code).toBe(0);
    expect(existsSync(join(cwd, ".cursor/mcp.json")) && existsSync(join(cwd, ".vscode/mcp.json"))).toBe(true);
    const d2 = tmp();
    expect(install({ cwd: d2, home, client: "cursor,nope" }).code).toBe(1);
    expect(existsSync(join(d2, ".cursor/mcp.json"))).toBe(false);
  });
});
