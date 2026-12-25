// `ghostwright mcp`: the calling agent is the model. It does a task once through small tools, Ghostwright
// records it as a flow, and from then on the flow is one typed tool (`skill_<name>`) that replays with no model.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { join, resolve } from "node:path";
import { local } from "./browser.js";
import { GhostwrightError } from "./errors.js";
import { Flow, Ghostwright } from "./ghostwright.js";
import { recipeName, type Recipe, type Step } from "./recipe.js";
import { allowDomainPatterns, parseSecret } from "./secrets.js";
import type { Action } from "./engine/session.js";
import { Store } from "./store.js";

export interface McpOptions {
  store?: string;
  headed?: boolean;
  /** `name=ENV_VAR@https://origin[,origin]` */
  secrets?: string[];
  version?: string;
  /** reply to a call still running after this many ms with what there is; result() returns the rest (default 50000) */
  replyMs?: number;
  /** hosts (and their subdomains) pages may go to: http and https on any port, or `host:port` that port only; none = no limit */
  allowDomains?: string[];
  /** where skills that download save their files (default: <store>/downloads/<skill>/) */
  downloads?: string;
  /** let `do` upload files from outside the working folder (default: refused) */
  allowUploadOutsideCwd?: boolean;
  /** write one HTML report per skill call into this folder; the result carries its path as `report` */
  reports?: string;
  /** with `reports`: a small screenshot per step (slower) */
  reportShots?: boolean;
}

const PARAM_TYPES = new Set(["string", "number", "boolean"]);

/** A saved flow's params as the input schema of its tool. */
export function skillInputSchema(recipe: Pick<Recipe, "params"> & { steps?: Step[] }): Record<string, unknown> {
  const props = (recipe.params?.properties || {}) as Record<string, { type?: string }>;
  // a param that holds the path of a file a step uploads
  const files = new Set((recipe.steps || []).filter(s => s.upload).map(s => /^\{\{\s*([A-Za-z_]\w*)\s*\}\}$/.exec(s.text || "")?.[1]));
  return {
    type: "object",
    properties: Object.fromEntries(Object.entries(props).map(([k, s]) => [k, { type: PARAM_TYPES.has(s?.type || "") ? s.type : "string", ...(files.has(k) ? { format: "file-path", description: "path of a file to upload, on the machine that runs this skill; it must be inside the working folder unless the server was started with --allow-upload-outside-cwd" } : {}) }])),
    required: [...(recipe.params?.required || [])],
    additionalProperties: false,
  };
}

/** The inputs of a tool call against its input schema: a clear message naming the field, never a raw error. */
export function checkInput(tool: string, schema: any, args: unknown): void {
  if (args == null || typeof args !== "object" || Array.isArray(args)) throw new TypeError(`${tool}: the input must be an object`);
  const a = args as Record<string, unknown>;
  for (const k of schema.required || []) if (a[k] === undefined) throw new TypeError(`${tool}: "${k}" is required`);
  for (const [k, v] of Object.entries(a)) {
    const p = schema.properties?.[k];
    if (!p) { if (schema.additionalProperties === false) throw new TypeError(`${tool}: "${k}" is not an input of this tool (inputs: ${Object.keys(schema.properties || {}).join(", ") || "none"})`); continue; }
    if (v === undefined) continue;
    const t = p.type, got = Array.isArray(v) ? "array" : v === null ? "null" : typeof v;
    const ok = t === undefined || (t === "integer" ? Number.isInteger(v) : t === "object" ? got === "object" : t === "array" ? got === "array" : got === t);
    if (!ok) throw new TypeError(`${tool}: "${k}" must be ${t === "integer" ? "a whole number" : (/^[aeiou]/.test(t) ? "an " : "a ") + t} (got ${got})`);
    if (p.enum && !p.enum.includes(v)) throw new TypeError(`${tool}: "${k}" must be one of ${p.enum.join(", ")}`);
  }
}

const note = (title: string, o: Record<string, boolean> = {}) => ({ title, readOnlyHint: false, destructiveHint: false, openWorldHint: true, ...o });
const TOOLS = [
  { name: "open", description: "Open a URL in the browser and return the page view (elements have [id]s). While learning, this is the flow's first step: call learn first.", inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] }, annotations: note("Open a page") },
  { name: "view", description: "The current page as text, with [id]s for do().", inputSchema: { type: "object", properties: {} }, annotations: note("Read the page", { readOnlyHint: true }) },
  {
    name: "do",
    description: "Do one thing on the page by element id from view(). When a click should give a file, pass download: true; without it a file that starts after your next call is not seen. A value taken from the page (a name, number, price or id you want a replay to use as it is THEN) must be read() first and used as %saved.<step>.<field>%: typing or choosing it here as plain text saves that one literal value in the skill. Checked: ok only when the page shows the effect. Typed text may hold %param% (a param given to learn)__SECRETS__, or %saved.<step>.<field>% (a value a read returned earlier in this recording; read() lists them). upload puts the file at path into a file input: path must be %param% (a param given to learn that holds a file path) and inside the working folder. A click or open that downloads is recorded as a download step. Purchases are refused.",
    inputSchema: {
      type: "object",
      properties: {
        action: { enum: ["click", "type", "select", "press", "check", "uncheck", "hover", "scroll", "back", "wait", "upload"] },
        id: { type: "integer", description: "element [id] from view()" },
        text: { type: "string", description: "for type" }, submit: { type: "boolean", description: "type: press Enter after" }, clear: { type: "boolean" },
        option: { type: "string", description: "for select" }, keys: { type: "string", description: "for press, e.g. Enter" },
        dy: { type: "number", description: "scroll pixels" }, ms: { type: "number", description: "wait" },
        path: { type: "string", description: "for upload: %param% holding the file path (id is the file input, or the button that opens the file chooser)" },
        download: { type: "boolean", description: "true when this click must give a file: the call waits for the download to begin (up to 60 s) and to finish, fails if none comes, and the skill waits for it on replay. Without it a file that starts after your next call is not seen" },
        literal: { type: "boolean", description: "keep typed text, an option or an address exactly as given: no automatic reference to a value an earlier read() returned (when the text equals one, it is saved as a reference otherwise, and the reply says so)" },
      },
      required: ["action"],
    },
    annotations: note("Act on the page", { destructiveHint: true }),
  },
  {
    name: "read",
    description: "Read data off the page. You read the answer from view() and pass it with a JSON Schema; Ghostwright checks it against the page and compiles it to a page read when it can. While recording, the values it returns can be used by later do() text, open() addresses and choices as %saved.<step>.<field>% (the reply lists them); a later step that types, chooses or opens a value equal to one is saved with that reference, so a replay uses the value read in that run. These shapes compile: an object of strings and numbers (its fields from one part of the page; values that sit in separate parts of the page are better read one at a time, each as a plain value), an object holding a list of such objects, a top-level list, or one plain value (strings should be the page's own text, one value per field, not empty; numbers must appear on the page as whole numbers). The view may shorten long text: copy what the page says, Ghostwright checks against the page's full text. The result says whether it compiled (replays then need no model) or not (a replay then returns needs_read: you read it from the view).",
    inputSchema: { type: "object", properties: { what: { type: "string" }, schema: { type: "object", description: "JSON Schema of the answer" }, answer: { description: "the data, matching schema" } }, required: ["what", "schema", "answer"] },
    annotations: note("Read data from the page", { readOnlyHint: true }),
  },
  {
    name: "learn",
    description: "Start recording a skill. When a click should give a file, pass download: true on that do(); without it a file that starts after your next call is not seen. params are example values you will type or open in this run; wherever one appears in what you do it becomes an input of the skill. Anything else you type or choose is saved as that one literal value: a value that comes from the page (a customer, an order number) has to be read() first and used as %saved.<step>.<field>%, or the skill is hardwired to what you saw. Then open, do and read, then save.",
    inputSchema: { type: "object", properties: { name: { type: "string", description: "a-z, 0-9 and - only" }, description: { type: "string", description: "what the skill does, shown to agents that use it" }, params: { type: "object", description: "example value per input (string, number or boolean), e.g. { \"query\": \"laptop\" }" } }, required: ["name", "description"] },
    annotations: note("Start recording a skill", { openWorldHint: false }),
  },
  { name: "save", description: "Save the recording as a skill: a tool named skill_<name> appears. Returns warnings (a step left out, a read that will need you on every run, a param no step uses). A skill with inputs is NOT saved while a click or option holds an identifier (INV-100) taken from the page without a read(): the reply says what to do; accept_literals: true saves it as it is.", inputSchema: { type: "object", properties: { accept_literals: { type: "boolean", description: "save although a step keeps an identifier as one fixed value, because it is the same for every input" } } }, annotations: note("Save the skill", { openWorldHint: false }) },
  { name: "discard", description: "Stop recording without saving.", inputSchema: { type: "object", properties: {} }, annotations: note("Discard the recording", { openWorldHint: false }) },
  { name: "result", description: "The reply of a call that answered running: true. Returns it when it has finished (kept until read), else waits for it again up to the same time limit. While a call runs, other tools answer busy.", inputSchema: { type: "object", properties: {} }, annotations: note("Get the rest of a long call", { readOnlyHint: true, openWorldHint: false }) },
  { name: "skills", description: "The saved skills.", inputSchema: { type: "object", properties: {} }, annotations: note("List skills", { readOnlyHint: true, openWorldHint: false }) },
];

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };

export async function runMcp(o: McpOptions = {}): Promise<void> {
  const store = o.store || ".ghostwright";
  const secrets = Object.fromEntries((o.secrets || []).map(parseSecret));
  const origins = allowDomainPatterns(o.allowDomains || []);
  if (o.replyMs !== undefined && !(Number.isInteger(o.replyMs) && o.replyMs >= 100)) throw new TypeError("--reply-ms needs a whole number of milliseconds, 100 or more");
  const names = Object.keys(secrets);
  const secretNote = names.length ? `Secrets (names only; the values are never shown): ${names.map(n => `%${n}%`).join(", ")}. Type one with do(type, text: "%${names[0]}%"); it is typed only on its own origin.` : "No secrets are configured.";
  const warned: string[] = [];
  if (o.reports && o.reportShots && names.length) console.error("ghostwright: --report-shots takes no screenshots while --secret is set (a picture cannot be checked for a secret); the reports say so");
  let gw: Ghostwright | null = null;
  let flow: Flow | null = null;
  let desc = "";
  // a read given as a plain value or a list is wrapped as { value } so it compiles, and unwrapped in the skill's output
  let wrapped = false, wraps = 1;
  // no model key is needed: a model is used only when GHOSTWRIGHT_MODEL is set (then self-repair runs as in the library)
  const browser = async () => gw ??= await Ghostwright.create({
    browser: local({ headless: !o.headed }), store, secrets, warnings: false,
    model: process.env.GHOSTWRIGHT_MODEL || undefined,
    allowedOrigins: origins.length ? origins : undefined,
    allowUploadOutsideCwd: o.allowUploadOutsideCwd,
    onEvent: e => { if (e.type === "warning" && !(e as any).step) warned.push(e.message); },
  });

  const server = new Server({ name: "ghostwright", version: o.version || "0.0.0" }, {
    capabilities: { tools: { listChanged: true } },
    instructions: `Ghostwright: learn a website task once, keep it as a tool. Call learn(name, description, params), then open, do and read, then save; a tool skill_<name> appears. ${secretNote}${origins.length ? ` Pages are limited to: ${(o.allowDomains || []).join(", ")}.` : ""}`,
  });

  const savedSkills = () => { const st = gw?.store ?? new Store(store); return st.list().map(f => st.load(f.name)).filter((r): r is Recipe => !!r); };
  const needsReader = (r: Recipe) => r.steps.some(s => s.kind === "extract" && s.how?.model);
  const tools = () => [
    ...TOOLS.map(t => t.name === "do" ? { ...t, description: t.description.replace("__SECRETS__", names.length ? `, or a secret by name: ${names.map(n => `%${n}%`).join(", ")} (typed only on its own origin, never shown)` : " (no secrets are configured)") } : t),
    ...savedSkills().map(r => ({
      name: "skill_" + r.name,
      description: String(r.meta?.description || `Replays the saved flow ${r.name}`) + " Replays with no model; on a failure it returns the failing step and the page view, and leaves the browser there." + (needsReader(r) ? " It has reads that need you: it returns needs_read with the page view." : "") + (r.steps.some(x => x.download) ? " It downloads files: the result lists each as downloads (path, name, size, url)." : ""),
      inputSchema: skillInputSchema(r),
      annotations: note(r.name, { destructiveHint: true }),
    })),
  ];
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools() }));

  const text = (g: Ghostwright | null, v: unknown, isError = false): Result => {
    const t = typeof v === "string" ? v : JSON.stringify(v, null, 2);
    return { content: [{ type: "text", text: g ? g.secrets.scrub(t) : t }], ...(isError ? { isError: true } : {}) };
  };
  const pageView = async (g: Ghostwright) => (await g.observe()).view;
  const act = (g: Ghostwright, r: { ok: boolean; action: string; result: string; reason?: string }) => text(g, r.ok ? `${r.action}\n${r.result}` : `${r.action} did not work: ${r.reason}\n${r.result}`, !r.ok);
  const unwrap = (r: Recipe, out: any) => (r.meta?.unwrap && out && typeof out === "object" && "value" in out ? out.value : out);

  async function call(name: string, a: Record<string, any>): Promise<Result> {
    if (name === "skills") return text(null, savedSkills().map(r => ({ name: "skill_" + r.name, version: r.version, description: r.meta?.description, steps: r.steps.length })));
    const g = await browser();
    switch (name) {
      case "open": { const r = await g.goto(String(a.url)); return r.ok ? text(g, `${r.action}\n${await pageView(g)}`) : act(g, r); }
      case "view": return text(g, await pageView(g));
      case "do": {
        const act_: Action = { action: String(a.action) };
        for (const k of ["id", "text", "submit", "clear", "option", "keys", "dy", "ms"]) if (a[k] !== undefined) (act_ as any)[k] = a[k];
        if (act_.action === "upload") act_.files = a.path !== undefined ? [String(a.path)] : [];
        return act(g, await g.do(act_, { record: true, literal: a.literal === true, download: a.download === true }));
      }
      case "read": {
        const plain = a.schema?.type !== "object";
        // the first plain read of a recording is { value }, the next { value_2 } ...: they do not overwrite each other
        const key = plain && g.recorder && wrapped ? `value_${++wraps}` : "value";
        const schema = plain ? { type: "object", properties: { [key]: a.schema }, required: [key] } : a.schema;
        const r = await g.extract(String(a.what), schema, { answer: plain ? { [key]: a.answer } : a.answer });
        if (plain && g.recorder) { if (!wrapped) wraps = 1; wrapped = true; }
        const compiled = r.meta.layer !== "model";
        return text(g, { data: plain ? (r.data as any)[key] : r.data, compiled, layer: r.meta.layer, ...(r.refs?.length ? { refs: r.refs, refs_note: "while recording, use these in later do() text, open() addresses and choices; the replay fills in the value this run reads" } : {}), note: compiled ? "compiled: replays read this from the page with no model" : "not compiled: a replay returns needs_read with the page view, and you read it" });
      }
      case "learn": {
        const n = String(a.name);
        if (safeName(n) !== n) throw new TypeError(`learn: the name must be a-z, 0-9 and - only (got ${JSON.stringify(n)}${safeName(n) ? `; did you mean ${JSON.stringify(safeName(n))}?` : ""})`);
        const params = a.params ?? {};
        if (typeof params !== "object" || Array.isArray(params)) throw new TypeError("learn: params must be an object of example values");
        for (const [k, v] of Object.entries(params)) if (!PARAM_TYPES.has(typeof v)) throw new TypeError(`learn: param "${k}" must be a string, number or boolean example value (got ${Array.isArray(v) ? "array" : typeof v})`);
        flow = await g.flow(n, { params });
        desc = String(a.description);
        wrapped = false; wraps = 1;
        return text(g, `recording "${flow.name}". Call open, then do/read; save when done.`);
      }
      case "save": {
        if (!flow) throw new GhostwrightError("flow_closed", "not recording: call learn first");
        const params = g.recorder?.params || {};
        const lits = g.recorder?.literals ?? [];
        // a skill with inputs and a value hardwired to what was seen: the agent reads warnings and saves anyway, so not saved; the recording stays open
        if (lits.length && Object.keys(params).length && a.accept_literals !== true) return text(g, notSaved(lits), true);
        warned.length = 0;
        const recipe = await flow.save();
        flow = null;
        recipe.meta = { ...recipe.meta, description: g.secrets.scrub(desc), ...(wrapped && Object.keys(recipe.output.properties || {}).join() === "value" ? { unwrap: true } : {}) };
        g.store.promote(recipe);
        const w = [...warned];
        if (recipe.steps[0]?.kind !== "navigate") w.push("the flow does not start with open(): a replay starts on whatever page the browser is on");
        for (const s of recipe.steps) if (s.kind === "extract" && s.how?.model) w.push(`read ${s.id} (${JSON.stringify(s.goal || "")}) will need you on EVERY run: it did not compile, so the skill returns needs_read with the page view and you read it each time`);
        const used = JSON.stringify([recipe.steps, recipe.start_url]);
        for (const k of Object.keys(params)) if (!used.includes(`{{${k}}}`)) w.push(`param "${k}" is used by no step (its example value never appeared in what you typed, opened or chose): the skill input "${k}" changes nothing`);
        await server.sendToolListChanged();
        return text(g, { saved: "skill_" + recipe.name, version: recipe.version, steps: recipe.steps.length, warnings: w });
      }
      case "discard": flow?.discard(); flow = null; return text(g, "discarded");
    }
    if (name.startsWith("skill_")) return skill(g, name.slice(6), a);
    throw new GhostwrightError("unknown_tool", `no tool ${name}`);
  }

  let reportN = 0;
  async function skill(g: Ghostwright, name: string, args: Record<string, unknown>): Promise<Result> {
    if (g.recorder) throw new GhostwrightError("flow_open", `still recording "${g.recorder.name}": save or discard it first`);
    const report = o.reports ? resolve(join(o.reports, `${name}-${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}-${++reportN}.html`)) : undefined;
    // where the report is, or why it was not written (never a path that is not there)
    const rep = (x: { report?: string; reportError?: string }) => (x.report ? { report: x.report } : x.reportError ? { report_error: x.reportError } : {});
    try {
      const r = await g.run(name, args, { deferReads: true, downloadDir: o.downloads, report, reportShots: o.reportShots });
      const recipe = g.store.load(name)!;
      const base = { ...rep(r), output: unwrap(recipe, r.output), version: r.version, steps: r.steps, modelCalls: r.meta.modelCalls, ms: r.meta.ms, ...(r.downloads?.length ? { downloads: r.downloads } : {}) };
      // not an error: the steps ran; what is left is for the caller to read
      if (r.needsRead?.length) return text(g, { ok: false, status: "needs_read", note: "the steps ran; read what needs_read lists from its view, answering by its schema (the output below lacks it)", needs_read: r.needsRead, ...base });
      return text(g, { ok: true, ...base });
    } catch (e) {
      // no hidden success: which step, why, and where the browser is; it stays there so the host can finish and re-record
      const f = e as GhostwrightError & { step?: string };
      if (!(f instanceof GhostwrightError) || f.code === "not_found" || f.code === "params_invalid" || f.code.startsWith("secret_")) throw e;
      return text(g, { ok: false, code: f.code, step: f.step, reason: f.message, ...rep(f as object), view: await pageView(g).catch(() => "") }, true);
    }
  }

  // One browser: one call at a time. A call still running at replyMs answers running: true (many clients
  // give up at 60 s); its reply is kept until result() reads it. While a call runs, other tools answer busy.
  const replyMs = o.replyMs ?? 50000;
  let running: { name: string; p: Promise<Result>; detached: boolean } | null = null;
  const unread: { name: string; r: Result }[] = [];
  // a reply fetched through result() says which call it belongs to
  const tagged = (name: string, r: Result): Result => {
    const t = (r.content[0] as { text: string }).text;
    try { const j = JSON.parse(t); if (j && typeof j === "object" && !Array.isArray(j)) return { ...r, content: [{ type: "text", text: JSON.stringify({ tool: name, ...j }, null, 2) }] }; } catch { /* plain text */ }
    return { ...r, content: [{ type: "text", text: `(reply of ${name})\n${t}` }] };
  };
  const attach = (r: NonNullable<typeof running>) => new Promise<Result>(res => {
    r.detached = false;
    const t = setTimeout(() => { r.detached = true; res(text(gw, { running: true, tool: r.name, note: "still running: call result() for the rest; other tools answer busy until then" })); }, replyMs);
    void r.p.then(x => { clearTimeout(t); if (!r.detached) res(x); });
  });
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name, args = (req.params.arguments ?? {}) as Record<string, any>;
    if (name === "result") {
      if (unread.length) { const u = unread.shift()!; return tagged(u.name, u.r); }
      if (!running) return text(gw, "nothing is running and no finished reply is waiting", true);
      const r = running;
      return attach(r).then(x => (x.content[0] as { text: string }).text.includes('"running": true') ? x : tagged(r.name, x));
    }
    if (running) return text(gw, `busy: ${running.name} is still running; call result() for its reply (other tools answer once it has finished)`, true);
    const t = tools().find(x => x.name === name);
    const p = (async () => {
      try {
        if (!t) throw new GhostwrightError("unknown_tool", `no tool ${name}`);
        checkInput(name, t.inputSchema, args);
        return await call(name, args);
      } catch (e) { return text(gw, String((e as Error)?.message || e), true); }
    })();
    const r = { name, p, detached: false };
    running = r;
    void p.then(x => { if (running === r) running = null; if (r.detached) unread.push({ name: r.name, r: x }); });
    return attach(r);
  });

  await server.connect(new StdioServerTransport());
  process.stdin.on("end", () => void server.close());
  await new Promise<void>(res => { server.onclose = () => res(); });
  await (gw as Ghostwright | null)?.close();
}

/** the reply of save when a flow with inputs holds an identifier it took from the page; one step cannot be re-recorded, so the way out is discard + learn again */
export function notSaved(lits: { step: string; tokens: string[] }[]): string {
  const steps = lits.map(l => `step ${l.step} (the exact value ${l.tokens.map(t => JSON.stringify(t)).join(", ")})`).join("; ");
  return `NOT SAVED (nothing was saved; the recording is still open). This skill takes inputs, but ${steps} would be used for every input. Either (1) record it again so the value comes from the page: call discard, then learn again with the same params, repeat the steps, and before each step listed call read() on the value that appears in its name (here the id) and then click or choose the element as before: the click is tied to what the read returned (one step cannot be re-recorded alone); or (2) if the value really is the same for every input, call save again with accept_literals: true.`;
}

const safeName = (n: string) => { try { return recipeName(n); } catch { return ""; } };
