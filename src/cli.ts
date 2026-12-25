#!/usr/bin/env node
// ghostwright mcp [install] | list | run <flow> [k=v ...] | rollback <flow> [version] | view <url> | extract | init
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { Ghostwright } from "./ghostwright.js";
import { homedir } from "node:os";
import { local } from "./browser.js";
import { parseSecret } from "./secrets.js";
import { Store } from "./store.js";

const HELP = `ghostwright: browser flows that replay without a model

  ghostwright list                          saved flows in .ghostwright
  ghostwright run <flow> [key=value ...]    replay a flow (no model: a broken step fails); --secret name=ENV_VAR@https://origin
                                            --downloads <dir> (where download steps save, default .ghostwright/downloads/<flow>), --allow-upload-outside-cwd
                                            --report <file.html> (write a one-file visual report of the run, a failed run too), --report-shots (a small screenshot per step; slower)
  ghostwright rollback <flow> [version]     make an earlier version the active one
  ghostwright view <url>                    print the page view a model reads (no model, no key)
  ghostwright mcp                           MCP server (stdio): a coding agent learns a task once and keeps it as a tool, no model key
                                            --secret name=ENV_VAR@https://origin (repeatable), --allow-domain <host> (repeatable),
                                            --reply-ms <ms> (how long a call waits before it answers "running", default 50000), --headed,
                                            --downloads <dir>, --allow-upload-outside-cwd (upload files from outside the working folder),
                                            --reports <dir> (one HTML report per skill call; the path is in the result), --report-shots
  ghostwright mcp install                   write the MCP entry into your coding agent's config (Claude Code, Cursor, VS Code, Codex); merges, never overwrites
                                            --client <name> (repeatable), --scope project|user (default project), --print (show, write nothing); also --store, --secret, --allow-domain
  ghostwright init [file]                   write a quickstart script (default quickstart.mjs) to run with node
  ghostwright extract <url|file> "<what>"   read data off a page as JSON, with usage (needs --model or GHOSTWRIGHT_MODEL)
                                            --schema <file.json> for a JSON Schema of the answer

Options (also as --option=value): --store <dir> (default .ghostwright), --headed, --model <provider/model> (repairs), --version`;

const version = (): string => { try { return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version; } catch { return "unknown"; } };

async function main(argv: string[]): Promise<number> {
  const opts: Record<string, string | boolean> = {};
  const secrets: string[] = [], domains: string[] = [];
  const args: string[] = [];
  const VALUED = ["--secret", "--allow-domain", "--reply-ms", "--store", "--model", "--schema", "--client", "--scope", "--downloads", "--report", "--reports"];
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i], inline: string | undefined;
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    if (eq > 0) { inline = a.slice(eq + 1); a = a.slice(0, eq); }
    if (a === "--print") { if (inline !== undefined) { console.error("--print takes no value"); return 1; } opts.print = true; }
    else if (a === "--allow-upload-outside-cwd") { if (inline !== undefined) { console.error("--allow-upload-outside-cwd takes no value"); return 1; } opts.uploadOutside = true; }
    else if (a === "--report-shots") { if (inline !== undefined) { console.error("--report-shots takes no value"); return 1; } opts.reportShots = true; }
    else if (a === "--headed") { if (inline !== undefined) { console.error("--headed takes no value"); return 1; } opts.headed = true; }
    else if (VALUED.includes(a)) {
      const v = inline ?? argv[++i];
      if (v === undefined || (inline === undefined && v.startsWith("--"))) { console.error(`${a} needs a value`); return 1; }
      if (a === "--secret") secrets.push(v);
      else if (a === "--allow-domain") domains.push(v);
      else if (a === "--client" && typeof opts.client === "string") opts.client += "," + v; // repeatable
      else opts[a.slice(2)] = v;
    }
    else if (a === "-h" || a === "--help") { console.log(HELP); return 0; }
    else if (a === "-v" || a === "--version") { console.log(version()); return 0; }
    else if (a.startsWith("-") && a.length > 1 && !/^-\d/.test(a)) { console.error(`unknown option ${a}; ghostwright --help lists them`); return 1; }
    else args.push(a);
  }
  if (secrets.length && !["run", "mcp"].includes(args[0])) { console.error(`--secret works with run and mcp only`); return 1; }
  if (domains.length && args[0] !== "mcp") { console.error(`--allow-domain works with mcp only`); return 1; }
  if ((opts.downloads || opts.uploadOutside) && !["run", "mcp"].includes(args[0])) { console.error(`--downloads and --allow-upload-outside-cwd work with run and mcp only`); return 1; }
  if (opts.report && args[0] !== "run") { console.error(`--report works with run only (mcp: --reports <dir>)`); return 1; }
  if (opts.reports && args[0] !== "mcp") { console.error(`--reports works with mcp only (run: --report <file>)`); return 1; }
  if (opts.reportShots && !opts.report && !opts.reports) { console.error(`--report-shots needs --report (run) or --reports (mcp)`); return 1; }
  const store = String(opts.store || ".ghostwright");
  const [cmd, ...rest] = args;
  switch (cmd) {
    case "list": {
      if (rest.length) { console.error("list takes no arguments"); return 1; }
      const flows = new Store(store).list();
      if (!flows.length) console.log(`no flows in ${store}`);
      for (const f of flows) console.log(`${f.name}  v${f.version}  ${f.steps} steps`);
      return 0;
    }
    case "rollback": {
      if (!rest[0]) break;
      const r = new Store(store).rollback(rest[0], rest[1] ? Number(rest[1]) : undefined);
      console.log(`${r.name} is now v${r.version}`);
      return 0;
    }
    case "run": {
      if (!rest[0]) break;
      const params = Object.fromEntries(rest.slice(1).map(kv => { const i = kv.indexOf("="); return [kv.slice(0, i), kv.slice(i + 1)]; }));
      const gw = await Ghostwright.create({ browser: local({ headless: !opts.headed }), store, model: opts.model ? String(opts.model) : undefined, secrets: Object.fromEntries(secrets.map(parseSecret)), allowUploadOutsideCwd: !!opts.uploadOutside });
      // the report's path when it was written, else why not; a failed run says it before its error
      const said = (x: { report?: string; reportError?: string }) => { if (x.report) console.error(`report ${x.report}`); else if (x.reportError) console.error(`report not written: ${x.reportError}`); };
      try {
        const r = await gw.run(rest[0], params, { downloadDir: opts.downloads ? String(opts.downloads) : undefined, report: opts.report ? String(opts.report) : undefined, reportShots: !!opts.reportShots });
        console.log(JSON.stringify(r.output, null, 2));
        said(r);
        for (const d of r.downloads || []) console.error(`downloaded ${d.path}  ${d.size} bytes  from ${d.url}`);
        console.error(`v${r.version}  ${r.steps.length} steps  ${r.meta.modelCalls} model calls  ${r.meta.ms} ms${r.promoted ? `  repaired: ${r.repaired.join(", ")} -> v${r.promoted}` : ""}`);
      } catch (e) { said(e as object); throw e; } finally { await gw.close(); }
      return 0;
    }
    case "extract": {
      const [target, what] = rest;
      if (!target || !what) break;
      const model = opts.model ? String(opts.model) : process.env.GHOSTWRIGHT_MODEL;
      if (!model) { console.error("extract needs a model: --model provider/model or GHOSTWRIGHT_MODEL"); return 1; }
      const schema = opts.schema ? JSON.parse(readFileSync(String(opts.schema), "utf8")) : { type: "object" };
      const gw = await Ghostwright.create({ browser: local({ headless: !opts.headed }), store, model });
      try {
        const file = !/^[a-z]+:\/\//i.test(target) && existsSync(target);
        if (!file) await gw.goto(target);
        const r = await gw.extract(what, schema, file ? { file: target } : {});
        console.log(JSON.stringify(r.data, null, 2));
        const u = r.meta;
        console.error(`${u.modelCalls} model call${u.modelCalls === 1 ? "" : "s"}, ${u.inputTokens} tokens in, ${u.outputTokens} out, $${u.usd.toFixed(5)}${gw.usage().usdAssumed ? " (assumed price)" : ""}, ${u.ms} ms`);
      } finally { await gw.close(); }
      return 0;
    }
    case "init": {
      const file = rest[0] || "quickstart.mjs";
      if (existsSync(file)) { console.error(`${file} is already there; nothing was written`); return 1; }
      copyFileSync(new URL("../examples/quickstart.mjs", import.meta.url), file);
      console.log(`wrote ${file}\n\nRun it with a model key (it records a flow with the model, then replays it with none):\n  OPENAI_API_KEY=sk-... node ${file}\nAnother provider: GHOSTWRIGHT_MODEL=google/gemini-3.1-flash-lite with GEMINI_API_KEY, anthropic/... with ANTHROPIC_API_KEY, openrouter/... with OPENROUTER_API_KEY.\nNo key yet? This needs none:\n  npx ghostwright view https://books.toscrape.com`);
      return 0;
    }
    case "mcp": {
      // stdio server for a coding agent: it is the model; stdout carries the protocol only
      if (rest[0] === "install" && rest.length === 1) {
        const { install } = await import("./install.js");
        let r;
        try { r = install({ cwd: process.cwd(), home: homedir(), client: opts.client as string | undefined, scope: opts.scope as string | undefined, print: !!opts.print, store: opts.store as string | undefined, secrets, domains, replyMs: opts["reply-ms"] as string | undefined, headed: !!opts.headed, downloads: opts.downloads as string | undefined, uploadOutside: !!opts.uploadOutside, reports: opts.reports as string | undefined, reportShots: !!opts.reportShots }); }
        catch (e) { console.error((e as Error).message); return 1; }
        for (const l of r.out) console.log(l);
        for (const l of r.err) console.error(l);
        return r.code;
      }
      if (opts.client || opts.scope || opts.print) { console.error("--client, --scope and --print work with mcp install only"); return 1; }
      if (rest.length) { console.error("mcp takes no arguments"); return 1; }
      const ms = opts["reply-ms"] === undefined ? undefined : Number(opts["reply-ms"]);
      await (await import("./mcp.js")).runMcp({ store, headed: !!opts.headed, secrets, allowDomains: domains, replyMs: ms, version: version(), downloads: opts.downloads as string | undefined, allowUploadOutsideCwd: !!opts.uploadOutside, reports: opts.reports as string | undefined, reportShots: !!opts.reportShots });
      return 0;
    }
    case "view": {
      if (!rest[0]) break;
      if (!/^https?:\/\/[^/\s]+/i.test(rest[0])) { console.error(`view needs a full address starting with http:// or https:// (got ${JSON.stringify(rest[0])})`); return 1; }
      const gw = await Ghostwright.create({ browser: local({ headless: !opts.headed }), store });
      try {
        await gw.goto(rest[0]);
        console.log((await gw.observe()).view);
      } finally { await gw.close(); }
      return 0;
    }
  }
  console.log(HELP);
  return cmd ? 1 : 0;
}

main(process.argv.slice(2)).then(c => process.exit(c), e => { console.error(String(e?.message || e)); process.exit(1); });
