// A scripted MCP client over real stdio, for the ghostwright mcp tests.
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { tempStore } from "./helpers.js";

const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
export const SECRET = "s3cr3t-Hunter-42";

export interface Session { c: Client; store: string; call(name: string, args?: Record<string, unknown>): Promise<{ text: string; error: boolean; json: any }>; id(view: string, name: string): number; close(): Promise<void> }

export async function connect(extra: string[] = [], store = tempStore()): Promise<Session> {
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

/** A call that may answer running: true (the first one starts Chrome): wait for its reply with result(). */
export async function whole(s: Session, name: string, args?: Record<string, unknown>) {
  let r = await s.call(name, args);
  while (r.json?.running) r = await s.call("result");
  return r;
}
