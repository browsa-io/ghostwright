// ghostwright mcp install: write the MCP server entry into a coding agent's config, merging with what is there.
// Formats and paths are from each client's own documentation (see docs/mcp.md).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { allowDomainPatterns, parseSecret } from "./secrets.js";

type Scope = "project" | "user";
interface Client { label: string; project: string; user?: string; userHow?: string; key?: string; stdio?: boolean; toml?: boolean; marker: string }

// project/user: the file; key: the JSON object that holds servers; stdio: the entry carries "type": "stdio" (the client's docs list it as required)
const CLIENTS: Record<string, Client> = {
  "claude-code": { label: "Claude Code", project: ".mcp.json", key: "mcpServers", marker: ".claude", userHow: "claude mcp add --scope user ghostwright -- npx -y ghostwright mcp" },
  cursor: { label: "Cursor", project: ".cursor/mcp.json", user: ".cursor/mcp.json", key: "mcpServers", stdio: true, marker: ".cursor" },
  vscode: { label: "VS Code", project: ".vscode/mcp.json", key: "servers", stdio: true, marker: ".vscode", userHow: "run \"MCP: Open User Configuration\" in the command palette and add the entry" },
  codex: { label: "Codex", project: ".codex/config.toml", user: ".codex/config.toml", toml: true, marker: ".codex" },
};
const MARKERS: Record<string, string[]> = { "claude-code": [".mcp.json"] };

export interface InstallOptions { cwd: string; home: string; client?: string; scope?: string; print?: boolean; store?: string; secrets?: string[]; domains?: string[]; replyMs?: string; headed?: boolean; downloads?: string; uploadOutside?: boolean; reports?: string; reportShots?: boolean }

export function installArgs(o: InstallOptions): string[] {
  for (const s of o.secrets || []) parseSecret(s);
  allowDomainPatterns(o.domains || []);
  if (o.replyMs !== undefined && !/^\d+$/.test(o.replyMs)) throw new TypeError("--reply-ms needs a whole number of milliseconds, 100 or more");
  return ["-y", "ghostwright", "mcp", "--store", o.store || ".ghostwright",
    ...(o.secrets || []).flatMap(s => ["--secret", s]), ...(o.domains || []).flatMap(d => ["--allow-domain", d]),
    ...(o.replyMs !== undefined ? ["--reply-ms", o.replyMs] : []), ...(o.headed ? ["--headed"] : []),
    ...(o.downloads ? ["--downloads", o.downloads] : []), ...(o.uploadOutside ? ["--allow-upload-outside-cwd"] : []), ...(o.reports ? ["--reports", o.reports] : []), ...(o.reportShots ? ["--report-shots"] : [])];
}

const tomlBlock = (args: string[]) => `[mcp_servers.ghostwright]\ncommand = "npx"\nargs = [${args.map(a => JSON.stringify(a)).join(", ")}]\n`;

/** The text a file would have after the install, or null when it already holds the entry. */
function merged(c: Client, file: string, args: string[]): string | null | { error: string } {
  const have = existsSync(file) ? readFileSync(file, "utf8") : undefined;
  if (c.toml) {
    const block = tomlBlock(args);
    if (have === undefined) return block;
    if (have.replace(/\r\n/g, "\n").includes(block)) return null;
    // shortcut: TOML is not parsed (no dependency); an existing ghostwright table is left for the owner to edit
    if (/^\s*\[mcp_servers\.["']?ghostwright["']?\]/m.test(have)) return { error: "has a [mcp_servers.ghostwright] table with other settings; left unchanged, edit it by hand" };
    return have + (have && !have.endsWith("\n\n") ? (have.endsWith("\n") ? "\n" : "\n\n") : "") + block;
  }
  let doc: any = {}, indent: string | number = 2;
  if (have !== undefined && have.trim()) {
    try { doc = JSON.parse(have.replace(/^﻿/, "")); } catch (e) { return { error: `is not valid JSON (${(e as Error).message}); nothing changed` }; }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { error: "is not a JSON object; nothing changed" };
    indent = /^[ \t]+(?=")/m.exec(have)?.[0] ?? 2;
  }
  const servers = doc[c.key!] ?? (doc[c.key!] = {});
  if (typeof servers !== "object" || Array.isArray(servers)) return { error: `has "${c.key}" that is not an object; nothing changed` };
  const entry = { ...(c.stdio ? { type: "stdio" } : {}), command: "npx", args };
  if (JSON.stringify(servers.ghostwright) === JSON.stringify(entry)) return null;
  servers.ghostwright = entry;
  return JSON.stringify(doc, null, indent) + "\n";
}

/** Returns the lines to print and the exit code. */
export function install(o: InstallOptions): { out: string[]; err: string[]; code: number } {
  const scope = (o.scope ?? "project") as Scope;
  if (scope !== "project" && scope !== "user") return { out: [], err: [`--scope is project or user (got ${JSON.stringify(o.scope)})`], code: 1 };
  const want = o.client?.split(","); // several: --client a --client b, or a,b
  const bad = want?.find(id => !CLIENTS[id]);
  if (bad !== undefined) return { out: [], err: [`--client is one of ${Object.keys(CLIENTS).join(", ")} (got ${JSON.stringify(bad)})`], code: 1 };
  const args = installArgs(o);
  const base = scope === "user" ? o.home : o.cwd;
  const shown = (c: Client) => (scope === "user" ? "~/" : "") + (scope === "user" ? c.user! : c.project);
  const found = (id: string) => [CLIENTS[id].marker, ...(MARKERS[id] || [])].some(m => existsSync(join(o.cwd, m)))
    || existsSync(join(o.home, CLIENTS[id].marker));
  const ids = want ? want : Object.keys(CLIENTS).filter(id => (scope === "user" ? existsSync(join(o.home, CLIENTS[id].marker)) : found(id)));
  const out: string[] = [], err: string[] = [];
  let code = 0;
  if (!ids.length) {
    out.push("No coding agent found here or in your home folder. Add this server by hand:", "");
    for (const id of Object.keys(CLIENTS)) {
      const c = CLIENTS[id];
      out.push(`${c.label}: ${c.project}${c.user ? ` (user: ~/${c.user})` : ""}`, c.toml ? tomlBlock(args) : JSON.stringify({ [c.key!]: { ghostwright: { ...(c.stdio ? { type: "stdio" } : {}), command: "npx", args } } }, null, 2), "");
    }
    return { out, err, code: 0 };
  }
  for (const id of ids) {
    const c = CLIENTS[id];
    if (scope === "user" && !c.user) {
      (o.client ? err : out).push(`${c.label}: no user file written. ${c.userHow}`);
      if (o.client) code = 1;
      continue;
    }
    const file = join(base, scope === "user" ? c.user! : c.project);
    const r = merged(c, file, args);
    if (r === null) { out.push(`${shown(c)}: ghostwright is already installed`); continue; }
    if (typeof r !== "string") { err.push(`${shown(c)} ${r.error}`); code = 1; continue; }
    if (o.print) { out.push(`would write ${shown(c)}:`, r); continue; }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, r);
    out.push(`wrote ${shown(c)} (${c.label})`);
  }
  return { out, err, code };
}
