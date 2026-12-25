// Replaying a recipe. Each step finds its element with the locator chain,
// acts, and checks the effect. A step that breaks is repaired with one model
// call; the repaired recipe becomes the active version only after the whole
// run passed (output valid, assertions true).
import { accessSync, constants, mkdirSync, realpathSync, existsSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { Download } from "playwright-core";
import { compileExtract, readDom, ReadChanged, readJSON, regionsOf } from "./compile.js";
import type { Action, Target } from "./engine/session.js";
import { FlowError, GhostwrightError, SecretOriginError } from "./errors.js";
import { checkEffect, type Ghostwright, type Meta } from "./ghostwright.js";
import * as P from "./model/prompts.js";
import { evaluate, identifiers, pathMatches, readLeaves, render, type Recipe, type Step } from "./recipe.js";
import { coerce, toSchema, validate } from "./schema.js";
import { originAllowed, SecretNotAllowedError, TOKEN } from "./secrets.js";
import { buildReport, scrubReport, writeReport, type ReportStep } from "./report.js";

export interface RunOptions {
  /** repair broken steps with the model (default: the recipe's repair mode, "auto") */
  repair?: boolean;
  /** at most this many repaired steps in one run (default: recipe repair.max_steps, else every step: a redesign may break them all) */
  maxRepairs?: number;
  /**
   * A read that did not compile needs a model. With none, do not fail: run on and list it in `needsRead`
   * for the caller to read (the MCP server, where the calling agent is the model).
   */
  deferReads?: boolean;
  /** where steps that download save their files (default: <store>/downloads/<flow>/) */
  downloadDir?: string;
  /** the longest to wait for a download to finish once its step has run (default 60000 ms); a slower one fails the step */
  downloadTimeoutMs?: number;
  /** write a self-contained HTML report of this run to this file (a failed run too); `RunResult.report` is its absolute path */
  report?: string;
  /** with `report`: a small JPEG of the page after each step (costs replay time, see docs/record-replay.md); none at all in a run that has a declared secret */
  reportShots?: boolean;
}

/** A file a step downloaded in a run. */
export interface DownloadedFile {
  /** where it was saved (absolute) */
  path: string;
  /** the file's name there (made safe: no folders, no leading dot; a name already taken gets -1, -2 ...) */
  name: string;
  /** bytes */
  size: number;
  /** the address it came from */
  url: string;
}

/** A read the flow could not do itself: the caller reads it from the page. */
export interface NeedsRead { step: string; what: string; schema: unknown; view: string }

export interface StepReport { id: string; kind: string; layer: "replay" | "fetch" | "page_json" | "css" | "model" | "repair"; ms: number; by?: string; repaired?: boolean; skipped?: boolean }

export interface RunResult<T = any> {
  output: T;
  version: number;
  /** set when a repaired version was promoted by this run */
  promoted?: number;
  /** set when the repaired version waits for review (gw.promote(name) to use it) and why */
  draft?: { version: number; why: string };
  repaired: string[];
  steps: StepReport[];
  meta: Meta;
  /** with `deferReads`: the reads left to the caller; `output` lacks them */
  needsRead?: NeedsRead[];
  /** the files the flow's download steps saved, in order (absent when none) */
  downloads?: DownloadedFile[];
  /** with `report`: where the report was written (absolute); absent when it was not (see `reportError`) */
  report?: string;
  /** with `report`, when it could not be written: why (the run itself is not affected; a failed run's error carries the same field) */
  reportError?: string;
}

class StepFail extends Error { constructor(public why: string) { super(why); } }
/** A repair that may run only after a person looked at it. */
class NeedsReview { constructor(public steps: Step[], public why: string) {} }

export async function runFlow<T>(gw: Ghostwright, name: string, params: Record<string, unknown>, o: RunOptions): Promise<RunResult<T>> {
  if (!o.report) return runFlowInner<T>(gw, name, params, o);
  const trail: ReportStep[] = [], saved: DownloadedFile[] = [], b = gw.begin(), file = resolve(o.report);
  let r: RunResult<T> | undefined, err: GhostwrightError | undefined, thrown: unknown;
  try { r = await runFlowInner<T>(gw, name, params, o, trail, saved); return r; }
  catch (e) { thrown = e; err = e instanceof GhostwrightError ? e : new GhostwrightError("error", String((e as Error)?.message ?? e)); throw e; }
  finally {
    let why: string | undefined;
    try {
      const m = r?.meta ?? gw.end(b);
      // every text is scrubbed as a value, then escaped by the builder: never a replace over the built HTML
      const html = buildReport(scrubReport({ flow: name, version: r?.version ?? gw.store.load(name)?.version, inputs: params, secretNames: gw.secrets.names(), error: err && { code: err.code, message: err.message, step: (err as { step?: string }).step }, ms: m.ms, modelCalls: m.modelCalls, usd: m.usd, downloads: saved.map(d => ({ name: d.name, size: d.size })), steps: trail, ...(o.reportShots && NO_SHOTS_SECRETS(gw) ? { noShots: NO_SHOTS } : {}) }, t => gw.secrets.scrub(t)));
      why = writeReport(file, html);
    } catch (e) { why = (e as Error).message; }
    if (why) gw.tracer.write("warning", { flow: name, message: `the report was not written: ${why}` });
    const target = (r ?? thrown) as { report?: string; reportError?: string } | undefined;
    if (target && typeof target === "object") { if (why) target.reportError = why; else target.report = file; }
  }
}

/** One step for the report: what it targeted, its value (a secret as %NAME%), and the page after it (a failed step: the page it was on). */
const NO_SHOTS = "no screenshots: this run has secrets";
const NO_SHOTS_SECRETS = (gw: Ghostwright) => gw.secrets.names().length > 0;

async function describe(gw: Ghostwright, s: Step, params: Record<string, unknown>, status: ReportStep["status"], x: Partial<ReportStep>, shots?: true | string): Promise<ReportStep> {
  const safe = <T,>(f: () => T): T | undefined => { try { return f(); } catch { return undefined; } };
  // the text with params filled in and a secret as %name% exactly as declared (a one-time code says so)
  const typed = () => {
    let out = "", last = 0;
    const text = s.text || "";
    for (const m of text.matchAll(TOKEN)) {
      const local = gw.secrets.nameOfToken(m[1], m[2], m[3]);
      out += render(text.slice(last, m.index), params) + (local ? `%${local}${m[3] ? ":" + m[3] : ""}%${m[1] === "totp" ? " (one-time code)" : ""}` : shownTokens(m[0]));
      last = m.index! + m[0].length;
    }
    return out + render(text.slice(last), params);
  };
  const value = s.kind === "type" ? (s.upload ? safe(() => render(s.text || "", params)) : safe(typed) ?? shownTokens(s.text || ""))
    : s.kind === "select" ? safe(() => render(s.value || "", params))
    : s.kind === "navigate" || s.kind === "fetch" ? safe(() => renderUrl(s.url || "", params, gw))
    : s.kind === "press" ? s.keys : s.kind === "scroll" ? s.value : s.kind === "wait" ? s.for?.text : undefined;
  const addr = s.kind === "navigate" || s.kind === "fetch";
  const name = safe(() => render((s.kind === "extract" ? s.goal : s.target?.name || s.target?.text || s.goal) || s.target?.css || "", params)) || (addr ? value : undefined) || s.id;
  let shot: string | undefined, page: string | undefined;
  if (typeof shots === "string") x = { ...x, noShot: shots };
  else if (shots) shot = await gw.page.screenshot({ type: "jpeg", quality: 40 }).then(b => b.toString("base64"), () => undefined);
  if (status === "failed" && !gw.session.secretOnScreen) page = `${gw.session.currentURL}\n${await gw.page.title().catch(() => "")}\n\n${await gw.observe().then(v => v.view.slice(0, 2500), () => "")}`;
  return { id: s.id, kind: s.upload ? "upload" : s.kind, name, value: addr ? undefined : value, status, ms: 0, ...x, ...(shot ? { shot } : {}), ...(page ? { page } : {}) };
}

async function runFlowInner<T>(gw: Ghostwright, name: string, params: Record<string, unknown>, o: RunOptions, trail?: ReportStep[], got?: DownloadedFile[]): Promise<RunResult<T>> {
  const b = gw.begin();
  const recipe = gw.store.load(name);
  if (!recipe) throw new FlowError("not_found", `no saved flow "${name}" in ${gw.store.dir}`);
  for (const k of recipe.params?.required || []) {
    if (!(k in params)) throw new FlowError("params_invalid", `flow "${name}" needs param "${k}"`);
  }
  const allowRepair = (o.repair ?? recipe.repair?.mode !== "off") && gw.hasModel;
  // a redesigned site breaks most steps at once: by default each may be repaired once, which costs
  // what recording the flow again would
  const maxRepairs = o.maxRepairs ?? recipe.repair?.max_steps ?? Math.max(3, recipe.steps.length);
  const steps = recipe.steps.map(s => ({ ...s }));
  const reports: StepReport[] = [];
  const repaired: string[] = [];
  const saved: Record<string, unknown> = {};
  const output: Record<string, unknown> = {};
  const sparams = Object.fromEntries(Object.entries(params).map(([k, v]) => [k, v]));
  // the hosts the flow knows: a repair that goes elsewhere waits for review
  const knownHosts = new Set<string>([...((recipe.meta?.hosts as string[] | undefined) || []), ...recipe.steps.flatMap(x => stepHosts(x, "")), ...(recipe.start_url ? hostsOf(recipe.start_url) : [])]);
  const reviewWhy = new Set<string>();
  const needsRead: NeedsRead[] = [];
  const downloads: DownloadedFile[] = got ?? [];
  // a picture cannot be checked for a secret (an iframe, a canvas, a shadow tree): a run with any declared secret takes none
  const shots = (): true | string | undefined => (!o.reportShots ? undefined : NO_SHOTS_SECRETS(gw) ? NO_SHOTS : true);
  const dlDir = resolve(o.downloadDir ?? join(gw.store.dir, "downloads", name));

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const t0 = Date.now(), nd = downloads.length;
    // a step that downloads: it, and the download, must be done within downloadTimeoutMs of its start; the file is saved when the step is done
    const dlMs = o.downloadTimeoutMs ?? 60000;
    // shortcut: a download must start within 5 s of its step, when to upgrade: a page whose download starts later
    const collect = async () => {
      let got = gw.downloadsSince(t0);
      const wait = Math.min(60000, Math.max(5000, 2 * (s.download_after_ms ?? 0)));
      for (const until = Date.now() + wait; !got.length && Date.now() < until;) { await new Promise(r => setTimeout(r, 100)); got = gw.downloadsSince(t0); }
      if (!got.length) throw new FlowError("site_changed", `step ${s.id} (${s.goal || s.kind}) started no download, as it did when the flow was recorded`, s.id);
      for (const d of got) downloads.push(await saveDownload(d, dlDir, Math.max(1, dlMs - (Date.now() - t0 - (s.download_after_ms ?? 0))), s, dlMs));
    };
    const bounded = async <T,>(p: Promise<T>): Promise<T> => {
      if (!s.download) return p;
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new FlowError("download_failed", `step ${s.id} (${s.goal || s.kind}): the download did not finish in ${Math.round(dlMs / 1000)} s; nothing was saved`, s.id)), dlMs); });
      try { return await Promise.race([p, late]); } catch (e) {
        if (e instanceof FlowError && e.code === "download_failed") { p.catch(() => undefined); await gw.session.stopLoading(); for (const d of gw.downloadsSince(t0)) await d.cancel().catch(() => undefined); }
        throw e;
      } finally { clearTimeout(timer); }
    };
    try {
      const { value: got, ...rep } = await bounded(runStep(gw, s, sparams, saved, output, steps.slice(0, i + 1).some(usesParams), o.deferReads ? needsRead : undefined, (recipe.meta?.read_settle as Record<string, { first: number; gap: number }> | undefined)?.[s.id], recipe.output));
      reports.push({ id: s.id, kind: s.kind, ms: Date.now() - t0, ...rep });
      if (s.download && !rep.skipped) await collect();
      if (trail) trail.push(await describe(gw, s, sparams, rep.skipped ? "skipped" : "ok", { ms: Date.now() - t0, layer: rep.layer, returned: got, ...(downloads.length > nd ? { saved: downloads.slice(nd).map(d => d.name) } : {}), ...(rep.skipped ? { reason: "a read the caller must do (needs_read)" } : {}) }, shots()));
      gw.tracer.write("step", { step: s.id, kind: s.kind, status: "ok", layer: rep.layer, by: rep.by, ms: Date.now() - t0 });
    } catch (e) {
      const why = e instanceof StepFail ? e.why : (e as Error).message;
      gw.tracer.write("step", { step: s.id, kind: s.kind, status: "failed", reason: why });
      const ent = trail && await describe(gw, s, sparams, s.optional ? "skipped" : "failed", { ms: Date.now() - t0, reason: why }, shots());
      if (ent) trail!.push(ent);
      // a guard or a secret rule said no: not repaired another way
      if (e instanceof FlowError || e instanceof SecretOriginError || e instanceof SecretNotAllowedError || (e instanceof GhostwrightError && e.code.startsWith("secret_"))) throw e;
      if (s.optional) { reports.push({ id: s.id, kind: s.kind, layer: "replay", ms: Date.now() - t0, skipped: true }); continue; }
      if (!allowRepair || repaired.length >= maxRepairs) {
        throw new FlowError("site_changed", `step ${s.id} (${s.goal || s.kind}) failed: ${why}${hardwired(s, why)}${gw.hasModel ? "" : " (no model to repair it)"}`, s.id);
      }
      const fresh = await repairStep(gw, recipe, steps, i, why, sparams, saved, output);
      gw.emit({ type: "repair", flow: name, step: s.id, ok: !!fresh });
      if (!fresh) throw new FlowError("site_changed", `step ${s.id} (${s.goal || s.kind}) failed and could not be repaired: ${why}${hardwired(s, why)}`, s.id);
      if (fresh instanceof NeedsReview) {
        const draftSteps = [...steps];
        draftSteps.splice(i, 1, ...fresh.steps);
        const v = nextVersion(gw, recipe);
        gw.store.saveDraft(gw.secrets.safeRecipe({ ...recipe, version: v, steps: draftSteps, meta: { ...(recipe.meta || {}), repaired_from: recipe.version, repaired_steps: [...repaired, s.id], repaired_at: new Date().toISOString() } }), fresh.why);
        gw.tracer.write("draft", { flow: name, version: v, reason: fresh.why });
        throw new FlowError("needs_review", `step ${s.id} (${s.goal || s.kind}) failed: ${why}. ${fresh.why}: nothing was typed; saved as draft v${v}, gw.promote("${name}") uses it`, s.id);
      }
      // what the repair reaches: hosts it goes to or acts on, secrets typed somewhere new
      for (const f of fresh) {
        for (const h of stepHosts(f, gw.session.currentURL)) if (!knownHosts.has(h)) reviewWhy.add(`a repaired step goes to a new host: ${h}`);
        if (f.kind === "type" && TOKEN_TEST.test(f.text || "") && !(s.kind === "type" && sameTarget(s.target, f.target))) reviewWhy.add(`a repaired step types a secret into another field (${f.target?.name || f.target?.css || "?"})`);
      }
      // the repaired steps take the broken one's place (and a fetch the extract read from)
      let at = i;
      if (s.kind === "extract" && s.from === "saved" && i > 0 && steps[i - 1].kind === "fetch" && steps[i - 1].save_as === s.source) {
        steps.splice(i - 1, 1);
        at = i - 1;
      }
      // An instruction that took several actions was recorded as several steps with the same goal
      // (open the dropdown, pick the option). A repair carries the instruction out again, whole: when
      // it took more than one action, the steps after this one that belong to the same instruction
      // are replaced with it, not run again on top of it.
      let also = 0;
      if (s.goal && s.kind !== "extract") while (also < fresh.length - 1 && steps[at + 1 + also] && steps[at + 1 + also].goal === s.goal && steps[at + 1 + also].kind !== "extract") also++;
      const gone = steps.slice(at + 1, at + 1 + also).map(x => x.id);
      steps.splice(at, 1 + also, ...fresh);
      i = at + fresh.length - 1;
      repaired.push(s.id, ...gone);
      reports.push({ id: s.id, kind: s.kind, layer: "repair", ms: Date.now() - t0, repaired: true });
      if (ent) Object.assign(ent, { status: "repaired", layer: "repair", ms: Date.now() - t0, page: undefined, ...(shots() ? await describe(gw, s, sparams, "ok", {}, shots()).then(d => ({ shot: d.shot, noShot: d.noShot })) : {}) });
      if (s.download) await collect();
    }
  }

  // the whole run must pass before a repair is kept
  const out = coerce(recipe.output, output);
  // reads left to the caller: the output is partial, and nothing is repaired or promoted
  if (needsRead.length) {
    gw.tracer.write("run", { flow: name, status: "needs_read", steps: reports.length });
    return { output: out as T, version: recipe.version, repaired, steps: reports, meta: gw.end(b), needsRead, ...(downloads.length ? { downloads } : {}) };
  }
  const err = validate(recipe.output, out);
  const failedAssert = (recipe.assertions || []).find(a => {
    try { return !evaluate(a.expr, { output: out, saved, params }); } catch { return true; }
  });
  if (err || failedAssert) {
    const why = err || `assertion failed: ${failedAssert!.expr}`;
    if (repaired.length) gw.store.saveDraft({ ...recipe, version: recipe.version + 1, steps }, why);
    throw new FlowError("invalid_output", `flow "${name}": ${why}`);
  }
  let promoted: number | undefined;
  let draft: { version: number; why: string } | undefined;
  // a "repair" that ended on the very steps the flow already had (the element only came late, and
  // the model picked the same one) is not a new version
  const same = repaired.length > 0 && JSON.stringify(steps) === JSON.stringify(recipe.steps);
  if (repaired.length && !same) {
    const next: Recipe = gw.secrets.safeRecipe({ ...recipe, version: nextVersion(gw, recipe), steps, meta: { ...(recipe.meta || {}), repaired_from: recipe.version, repaired_steps: repaired, repaired_at: new Date().toISOString() } });
    if (recipe.repair?.mode === "review" || reviewWhy.size) {
      draft = { version: next.version, why: reviewWhy.size ? [...reviewWhy].join("; ") : "the flow's repairs are reviewed (repair.mode review)" };
      gw.store.saveDraft(next, draft.why);
      gw.tracer.write("draft", { flow: name, version: next.version, reason: draft.why });
    } else {
      gw.store.promote(next);
      promoted = next.version;
      gw.emit({ type: "promote", flow: name, version: next.version });
      gw.tracer.write("promote", { flow: name, version: next.version });
    }
  }
  gw.tracer.write("run", { flow: name, status: "ok", steps: reports.length, repaired });
  return { output: out as T, version: promoted ?? recipe.version, promoted, ...(draft ? { draft } : {}), repaired, steps: reports, meta: gw.end(b), ...(downloads.length ? { downloads } : {}) };
}

/**
 * Waits for a download to finish and saves it in `dir` under its own name, made safe. A download that
 * fails, or is not done in `ms`, fails the step.
 * shortcut: only measured with local(), when to upgrade: cdp() and Phantom browsers.
 */
async function saveDownload(d: Download, dir: string, ms: number, s: Step, limitMs = ms): Promise<DownloadedFile> {
  const url = d.url();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"late">(r => { timer = setTimeout(() => r("late"), ms); });
  try {
    const r = await Promise.race([d.failure(), late]);
    if (r === "late") { await d.cancel().catch(() => undefined); throw new FlowError("download_failed", `step ${s.id} (${s.goal || s.kind}): the download from ${url} did not finish in ${Math.round(limitMs / 1000)} s; nothing was saved`, s.id); }
    if (r) throw new FlowError("download_failed", `step ${s.id} (${s.goal || s.kind}): the download from ${url} failed: ${r}`, s.id);
  } finally { clearTimeout(timer); }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // a name from the server is never a path: no folders, nothing hidden, never over a file already there
  const clean = (d.suggestedFilename() || "").replace(/[\\/\0\r\n]/g, "_").replace(/^\.+/, "_").trim();
  // a long name is cut in the middle: its extension stays
  const ext = /\.[A-Za-z0-9]{1,16}$/.exec(clean)?.[0] ?? "";
  const safe = (clean.length > 200 ? clean.slice(0, 200 - ext.length) + ext : clean) || "download";
  const dot = safe.lastIndexOf(".") > 0 ? safe.lastIndexOf(".") : safe.length;
  let name = safe;
  for (let n = 1; existsSync(join(dir, name)); n++) name = `${safe.slice(0, dot)}-${n}${safe.slice(dot)}`;
  const path = join(dir, name);
  if (basename(path) !== name || !path.startsWith(dir + sep)) throw new FlowError("download_failed", `step ${s.id}: the download's name ${JSON.stringify(name)} would leave the downloads folder; nothing was saved`, s.id);
  await d.saveAs(path);
  return { path, name, size: statSync(path).size, url };
}

/** What an upload may be: at most this many bytes. shortcut: a fixed 50 MB, when to upgrade: a flow that uploads bigger files. */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/**
 * The real path of a file to upload, or an error saying why not: it must exist, be a readable file of at most
 * MAX_UPLOAD_BYTES, and (unless `allowOutside`) lie inside the working folder (symbolic links are followed first).
 */
export function checkUploadPath(p: string, allowOutside = false): string {
  let real: string;
  try { real = realpathSync(resolve(p)); } catch { throw new Error(`the file ${JSON.stringify(p)} does not exist`); }
  const root = realpathSync(process.cwd());
  if (!allowOutside && real !== root && !real.startsWith(root + sep)) throw new Error(`the file ${JSON.stringify(p)} is outside the working folder ${root}: move it there, or allow it with allowUploadOutsideCwd (--allow-upload-outside-cwd)`);
  const st = statSync(real);
  if (!st.isFile()) throw new Error(`${JSON.stringify(p)} is not a file`);
  try { accessSync(real, constants.R_OK); } catch { throw new Error(`the file ${JSON.stringify(p)} is not readable`); }
  if (st.size > MAX_UPLOAD_BYTES) throw new Error(`the file ${JSON.stringify(p)} is ${st.size} bytes; the limit is ${MAX_UPLOAD_BYTES} (50 MB)`);
  return real;
}

const TOKEN_TEST = /\{\{\s*(secret|totp)\s*:/;

export function hostsOf(url: string): string[] {
  try { const u = new URL(url); return u.host ? [u.host.toLowerCase()] : []; } catch { return []; }
}

/** The hosts a step goes to (navigate, fetch) or acts on (the page it ran on). */
function stepHosts(s: Step, pageURL: string): string[] {
  if ((s.kind === "navigate" || s.kind === "fetch") && s.url && !/^\{\{/.test(s.url)) return hostsOf(s.url);
  if (["click", "type", "select", "press"].includes(s.kind) && pageURL) return hostsOf(pageURL);
  return [];
}

function sameTarget(a?: Step["target"], b?: Step["target"]): boolean {
  if (!a || !b) return false;
  return (!!a.role && a.role === b.role && a.name === b.name) || (!!a.css && a.css === b.css);
}

function nextVersion(gw: Ghostwright, r: Recipe): number {
  return Math.max(r.version, ...gw.store.versions(r.name)) + 1;
}

/** The local secret names a step's text types. */
export function stepSecrets(gw: Ghostwright, s: string): string[] {
  return [...new Set([...s.matchAll(TOKEN)].map(m => gw.secrets.nameOfToken(m[1], m[2], m[3])).filter((x): x is string => !!x))];
}

/**
 * Fills {{param}} now and {{secret:...}} at the keystroke: a text with
 * secrets comes back as `secretText`, resolved for the field's own document.
 */
function fillText(gw: Ghostwright, s: string, params: Record<string, unknown>): { text?: string; secretText?: NonNullable<Action["secretText"]>; shown?: string } {
  // the text between secret tokens gets its params and read values; they are plain text, never searched for tokens
  const parts: { lit: string; tok?: RegExpMatchArray }[] = [];
  let last = 0;
  for (const m of s.matchAll(TOKEN)) { parts.push({ lit: render(s.slice(last, m.index), params), tok: m }); last = m.index! + m[0].length; }
  const tail = render(s.slice(last), params);
  if (!parts.length) return { text: tail };
  const names: string[] = [];
  for (const { tok: m } of parts) {
    const local = gw.secrets.nameOfToken(m![1], m![2], m![3]);
    if (!local) throw new FlowError("secret_missing", `the flow types secret ${m![0].replace(/\s/g, "")}, which is not in this Ghostwright's secrets: add it to secrets (env(), secret() or browsaSecret() with that name)`);
    names.push(local);
  }
  const resolve = async (url: string) => {
    let value = "";
    for (const { lit, tok: m } of parts) value += lit + (await gw.secrets.valueFor(gw.secrets.nameOfToken(m![1], m![2], m![3])!, url));
    return value + tail;
  };
  return { secretText: { resolve, names }, shown: JSON.stringify(parts.map(p => p.lit + shownTokens(p.tok![0])).join("") + tail) };
}

/**
 * An address with its params and read values filled in. A value a read returned goes into the address as one
 * path segment or query value (percent-encoded), so it cannot add segments, parameters or a fragment; the one
 * exception is a placeholder that is the whole address (a read that returned an address).
 */
export function renderUrl(u: string, params: Record<string, unknown>, gw?: Ghostwright): string {
  const whole = /^\s*\{\{\s*(saved\.[A-Za-z0-9_.]+)\s*\}\}\s*$/.exec(u);
  if (whole && gw && whole[1] in params) return wholeLink(String(params[whole[1]]), gw.session.currentURL, params["~origin." + whole[1].split(".")[1]] as string | undefined, gw.session.allowedOrigins);
  return render(u.replace(/\{\{\s*(saved\.[A-Za-z0-9_.]+)\s*\}\}/g, (m, k: string) => (k in params ? encodeURIComponent(String(params[k])) : m)), params);
}

/**
 * A reference that is the whole address: the value is the address (a path or a relative address is resolved
 * against the current page). It must stay on the origin it was read from, or be allowed by the allow-list.
 */
export function wholeLink(value: string, base: string, readOrigin: string | undefined, allowed: string[] | null): string {
  let u: URL;
  try { u = new URL(value.trim(), base); } catch { throw new StepFail(`the value ${JSON.stringify(value.slice(0, 80))} is not an address`); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new StepFail(`the value ${JSON.stringify(value.slice(0, 80))} is not an http(s) address`);
  if (u.origin !== readOrigin && !(allowed && originAllowed(allowed, u.href))) throw new FlowError("blocked", `${u.host} was refused: the address is on another host than the page it was read from${readOrigin ? ` (${new URL(readOrigin).host})` : ""} and the allow-list does not list it`);
  return u.href;
}

/** a click or option recorded with an identifier (INV-100) that is no longer on the page: say it was hardwired, and how to record it again */
function hardwired(s: Step, why: string): string {
  const t = identifiers(s);
  if (!t.length || !/not found|no element matches/i.test(why)) return "";
  return `; this step was recorded with the exact value ${t.map(x => JSON.stringify(x)).join(", ")}, so it only finds that one: record it again, read() the value that appears in the name first, then click the element (or pass it as an input)`;
}

/** @internal the origin of an address ("" when it has none) */
export function originOfUrl(u: string): string { try { return new URL(u).origin; } catch { return ""; } }

/** {{secret:NAME:password}} -> %NAME:password%, for echoes. */
export function shownTokens(s: string): string {
  return s.replace(TOKEN, (_m, kind: string, n: string, field?: string) => `%${kind === "totp" ? "TOTP:" : ""}${n}${field ? ":" + field : ""}%`);
}

async function runStep(gw: Ghostwright, s: Step, params: Record<string, unknown>, saved: Record<string, unknown>, output: Record<string, unknown>, loose = false, defer?: NeedsRead[], settle?: { first: number; gap: number }, outSchema?: Recipe["output"]): Promise<Omit<StepReport, "id" | "kind" | "ms"> & { value?: unknown }> {
  const act = async (a: Action) => {
    const t0 = Date.now();
    const r = a.action === "upload" ? await gw.upload(a) : await gw.session.act(a);
    // a download a script starts a moment after the click is the step's effect
    if (s.download) await gw.lateDownload(r, a, t0, 3000);
    // a safety guard said no: the run stops there, it is not repaired another way
    if (r.guard) throw new FlowError("blocked", `step ${s.id} (${s.goal || s.kind}) was refused: ${r.reason}`, s.id);
    if (r.status === "challenge") await gw.handleChallenge(r.challenge?.kind || "unknown");
    else if (r.status === "ok" && r.dialog) {
      // the action opened a JavaScript dialog: answered as it was when recorded, else the step fails
      // with the dialog left for the repair to read and answer
      if (!s.dialog) throw new StepFail(`a ${r.dialog.type || "dialog"} opened that the flow has no answer for: ${JSON.stringify(String(r.dialog.message || "").slice(0, 120))}`);
      let text: string | undefined;
      if (s.dialog === "accept" && s.dialog_text != null) {
        const t = fillText(gw, s.dialog_text, params);
        text = t.secretText ? await t.secretText.resolve(gw.session.currentURL) : t.text;
      }
      const d = await gw.session.act({ action: "dialog", accept: s.dialog === "accept", ...(text != null ? { text } : {}) });
      if (d.status !== "ok") throw new StepFail(d.reason || "the dialog could not be answered");
    } else {
      if (s.dialog) throw new StepFail("the dialog that opened here when the flow was recorded did not open");
      const stateAfter = a.id != null ? gw.session.last?.byId.get(a.id)?.state : undefined;
      const chk = checkEffect(a, r, s.effect ?? null, { control: true, stateAfter });
      if (!chk.ok) throw new StepFail(chk.reason || "failed");
      await gw.followNewTab(r);
      // it went where it went when recorded
      const want = s.effect?.kind === "navigate" ? s.effect.path : undefined;
      if (want && r.navigation && !r.navigation.sameDocument) {
        let got = "";
        try { got = new URL(r.navigation.url).pathname; } catch { /* none */ }
        if (!pathMatches(want, got, params, loose)) throw new StepFail(`it went to ${got}, not ${want} as when the flow was recorded`);
      }
    }
    return r;
  };
  // a value an earlier read returned: it must have returned it in this run
  for (const m of JSON.stringify(s).matchAll(/\{\{\s*saved\.([a-z][a-z0-9_]*)\.([\w.]+)\s*\}\}/g)) {
    if (`saved.${m[1]}.${m[2]}` in params) continue;
    const why = defer?.some(d => d.step === m[1]) ? "that read did not compile and needs you (needs_read), so its value is not there" : "it returned nothing for it in this run";
    throw new FlowError("read_missing", `step ${s.id} (${s.goal || s.kind}) uses "${m[2]}", the value step ${m[1]} reads, but ${why}`, s.id);
  }
  const find = async (target = s.target) => {
    if (!target) throw new StepFail("the step has no target");
    const tpl = templated(target);
    if (tpl.length) {
      // a locator with a param must match with this run's value: the recorded
      // position (css, xpath) points at the recorded item, so it is not used
      const r = renderTarget(target, params);
      const strict: Target = { role: r.role, frame: r.frame, near: r.near };
      for (const k of tpl) (strict as any)[k] = (r as any)[k];
      // the item's text with a param in it ("{{item}} $49 In stock"): this run's value must be
      // there; the rest was the recorded item's
      if (tpl.includes("within")) strict.within = paramValues(target.within!, params);
      // only the context has the param ("Add" near "{{item}}"): the label and text still count
      if (!tpl.some(k => k !== "near" && k !== "within")) { strict.name = r.name; strict.text = r.text; }
      const until = Date.now() + patience(s);
      let hit = await gw.session.resolve(strict);
      while (!hit && Date.now() < until) { await new Promise(r => setTimeout(r, 250)); hit = await gw.session.resolve(strict); }
      if (!hit && gw.session.tied > 1) throw new StepFail(`${gw.session.tied} elements match ${tpl.map(k => `${k} "${(r as any)[k]}"`).join(" or ")} (the params of this run) and the step needs one`);
      if (!hit) throw new StepFail(`no element matches ${tpl.map(k => `${k} "${(r as any)[k]}"`).join(" or ")} (the params of this run)`);
      return hit;
    }
    // an element that comes late (a button a script adds, a result that loads) is waited for, about
    // as long as it took when the flow was recorded, before the step fails and is repaired
    const rendered = renderTarget(target, params);
    const until = Date.now() + patience(s);
    for (;;) {
      const hit = await gw.session.resolve(rendered);
      if (hit) return hit;
      if (Date.now() >= until) throw new StepFail("the element was not found");
      await new Promise(r => setTimeout(r, 250));
    }
  };
  switch (s.kind) {
    case "navigate": {
      const url = renderUrl(s.url!, params, gw);
      const r = await gw.session.act({ action: "navigate", url });
      if (r.guard) throw new FlowError("blocked", `step ${s.id} (navigate) was refused: ${r.reason}`, s.id);
      if (r.status === "challenge") await gw.handleChallenge(r.challenge?.kind || "unknown");
      else if (r.status !== "ok") throw new StepFail(r.reason || "navigation failed");
      return { layer: "replay" };
    }
    case "click": {
      const hit = await find();
      const action = s.state === "checked" ? "check" : s.state === "unchecked" ? "uncheck" : "click";
      // a toggle already in the state the step left it in (a section already open) is not clicked again
      const want = s.effect?.state, now = gw.session.last?.byId.get(hit.id)?.state;
      if (action === "click" && want && now && Object.entries(want).every(([k, v]) => now[k] === v)) return { layer: "replay", by: hit.by };
      await act({ action, id: hit.id });
      return { layer: "replay", by: hit.by };
    }
    case "type": {
      if (s.upload) {
        // the file is an input of the flow: its path is a param, checked now
        let path: string;
        try { path = checkUploadPath(render(s.text || "", params), gw.allowUploadOutsideCwd); } catch (e) { throw new FlowError("upload_refused", `step ${s.id} (${s.goal || s.kind}): ${(e as Error).message}; nothing was uploaded`, s.id); }
        const hit = await find();
        await act({ action: "upload", id: hit.id, files: [path] });
        return { layer: "replay", by: hit.by };
      }
      const hit = await find();
      const t = fillText(gw, s.text || "", params);
      // a secret goes only into the field its label or selector names, never one found by position
      if (t.secretText && !["role", "css"].includes(hit.by)) throw new StepFail(`the field for the secret was found only by its position (${hit.by}); nothing was typed`);
      await act({ action: "type", id: hit.id, text: t.text, secretText: t.secretText, textShown: t.shown, clear: s.clear ?? true, submit: s.submit });
      return { layer: "replay", by: hit.by };
    }
    case "select": {
      // the select's text is its option list, which holds the recorded choice: the param does not bind it
      const hit = await find(s.target && { ...s.target, text: undefined, near: s.target.near?.includes("{{") ? undefined : s.target.near });
      const option = render(s.value || "", params);
      // already on that option (the default one): choosing it again changes nothing, as with a toggle already set
      if (gw.session.last?.byId.get(hit.id)?.state?.value === option) return { layer: "replay", by: hit.by };
      await act({ action: "select", id: hit.id, option });
      return { layer: "replay", by: hit.by };
    }
    case "press":
      await act({ action: "press", keys: s.keys || "Enter" });
      return { layer: "replay" };
    case "scroll": {
      const v = s.value || "down";
      const id = s.target ? (await find()).id : undefined;
      // a page that cannot scroll yet (its content comes a moment later) is given the step's patience
      const until = Date.now() + patience(s);
      for (;;) {
        try {
          if (/^(top|bottom|\d+(\.\d+)?%)$/.test(v)) await act({ action: "scroll", to: v, id });
          else await act({ action: "scroll", dy: /^-?\d+$/.test(v) ? +v : (v === "up" ? -1 : 1) * 700 * (s.pages || 1), id });
          break;
        } catch (e) {
          if (!(e instanceof StepFail) || !/no effect/.test(e.why) || Date.now() >= until) throw e;
          await new Promise(r => setTimeout(r, 250));
        }
      }
      return { layer: "replay" };
    }
    case "wait": {
      if (s.hover && s.for?.target) {
        const hit = await find(s.for.target);
        await act({ action: "hover", id: hit.id });
        return { layer: "replay", by: hit.by };
      }
      if (s.for?.text) { await act({ action: "wait", for: "text", text: render(s.for.text, params), timeout: s.timeout_ms }); return { layer: "replay" }; }
      if (s.for?.target) {
        const end = Date.now() + (s.timeout_ms ?? 10000);
        for (;;) {
          try { await find(s.for.target); break; } catch (e) {
            if (!(e instanceof StepFail)) throw e;
            if (Date.now() > end) throw new StepFail("timeout waiting for the element");
          }
          await new Promise(r => setTimeout(r, 250));
        }
        return { layer: "replay" };
      }
      await act({ action: "wait", ms: s.timeout_ms ?? 500 });
      return { layer: "replay" };
    }
    case "fetch": {
      if (s.mutation) throw new StepFail("mutations are not replayed by fetch");
      const url = renderUrl(s.url!, params, gw);
      const r = await gw.session.evalMain(`fetch(${JSON.stringify(url)}, {method: ${JSON.stringify(s.method || "GET")}, credentials: "include", headers: ${JSON.stringify(s.headers || {})}}).then(r => r.text().then(t => JSON.stringify({status: r.status, text: t.slice(0, 5000000)}))).catch(e => JSON.stringify({error: String(e)}))`);
      const j = JSON.parse(r);
      if (j.error || j.status >= 400) throw new StepFail(`fetch failed: ${j.error || "HTTP " + j.status}`);
      try { saved[s.save_as!] = JSON.parse(j.text); } catch { throw new StepFail("fetch did not return JSON"); }
      return { layer: "fetch" };
    }
    case "extract": {
      const how = s.how || {};
      let value: unknown;
      let layer: StepReport["layer"] = "replay";
      if (how.model) {
        if (!gw.hasModel && defer) {
          defer.push({ step: s.id, what: s.goal || "the data", schema: s.output_schema || { type: "object" }, view: (await gw.observe()).view });
          return { layer: "replay", skipped: true };
        }
        if (!gw.hasModel) throw new FlowError("no_model", `step ${s.id} is an extract that did not compile, so it reads with a model on every run: pass model to Ghostwright.create()`, s.id);
        const sch = await toSchema(s.output_schema || { type: "object" });
        value = (await gw.modelExtract(s.goal || "the data", sch)).value;
        layer = "model";
      } else if (s.from === "saved") {
        value = readJSON(saved[s.source!], how);
        layer = "fetch";
      } else if (s.from === "page_json") {
        await notAtWork(gw);
        const docs = await gw.session.pageJson();
        const d = docs.find(x => x.sel === (s.source || "script#__NEXT_DATA__"));
        if (!d) throw new StepFail("the page JSON is gone");
        value = readJSON(d.json, how);
        layer = "page_json";
      } else {
        await notAtWork(gw);
        if (settle && !how.model) await reacted(gw, s, how, settle);
        const read = async () => {
          try { return await readDom(gw.session, how); } catch (e) { if (e instanceof ReadChanged) throw new StepFail(e.message); throw e; }
        };
        const empty = (v: unknown) => v == null || (Array.isArray(v) ? !v.length || v.every(r => r == null || (typeof r === "object" && Object.values(r as object).every(x => x == null || x === ""))) : typeof v === "object" && Object.values(v as object).every(x => x == null || x === ""));
        // content that comes late (a result that loads after a click) is waited for, as above
        const until = Date.now() + patience(s);
        value = await read();
        while (empty(value) && Date.now() < until) { await new Promise(r => setTimeout(r, 250)); value = await read(); }
        if (how.pick && Array.isArray(value)) value = value.map(r => (r as any)?.[how.pick!]);
        if (Array.isArray(value)) value = value.filter(v => v != null && v !== "" && (typeof v !== "object" || Object.values(v as object).some(x => x != null && x !== "")));
        if (Array.isArray(value) && how.limit) value = value.slice(0, how.limit);
        layer = "css";
      }
      if (value == null || (Array.isArray(value) && !value.length && !how.allow_empty) || (typeof value === "object" && !Array.isArray(value) && !Object.keys(value as object).length)) {
        throw new StepFail("the extract found nothing");
      }
      if (how.fields && !how.model && !how.pick) {
        // a field that no longer resolves anywhere means the page changed
        const rows = Array.isArray(value) ? value : [value];
        for (const k of Object.keys(how.fields)) if (rows.every(r => (r as any)?.[k] == null)) throw new StepFail(`field "${k}" was not found`);
      }
      place(output, value, how.into);
      // a later step may use what this read returned
      if (s.save_as) {
        const placed: Record<string, unknown> = {};
        place(placed, value, how.into);
        saved[s.save_as] = placed;
        // the value as the caller sees it in the output (12, not "In stock (12 available)"): what the recording matched
        Object.assign(params, readLeaves(s.save_as, coerce(outSchema, placed)));
        params["~origin." + s.save_as] = originOfUrl(gw.session.currentURL);
      }
      if (s.output_schema) {
        const e = validate(s.output_schema, coerce(s.output_schema, how.into ? { [how.into]: value } : value));
        if (e) throw new StepFail("the extracted data no longer fits: " + e);
      }
      return { layer, value };
    }
    case "assert": {
      let ok = false;
      try { ok = !!evaluate(s.expr || "true", { output, saved, params }); } catch { ok = false; }
      if (!ok) throw new StepFail(`assertion failed: ${s.expr}`);
      return { layer: "replay" };
    }
  }
  throw new StepFail(`step kind ${s.kind} is not supported by this version`);
}

/**
 * A read must not return what the page showed before it finished reacting to the step before: while the
 * page is at work (a request in flight, a loading indicator) the read waits, up to 30 s, then fails.
 */
async function notAtWork(gw: Ghostwright): Promise<void> {
  const until = Date.now() + 30000;
  let why = await gw.session.busy();
  while (why && Date.now() < until) { await new Promise(r => setTimeout(r, 300)); why = await gw.session.busy(); }
  if (why) throw new StepFail(`the page is still at work after 30 s (${why}): nothing was read, because it could be what was there before the page finished`);
}

/**
 * A read of a part of the page that changed after the action before it when it was recorded (a result
 * that replaces the old one after a delay, a page of rows that fills in) waits until that part has
 * changed since this run's action and then stayed still for twice the longest pause between the recorded
 * changes (at least 1 s, at most 5 s). With no change: it waits up to 5 s, or four times the recorded wait
 * for the first change (at most 30 s), and fails. A part that keeps changing for 30 s fails the same way.
 * shortcut: rows that arrive further apart than that window are read partly; widen the window if it matters.
 */
async function reacted(gw: Ghostwright, s: Step, how: NonNullable<Step["how"]>, st: { first: number; gap: number }): Promise<void> {
  const act = gw.session.lastAct;
  if (!act || act.navigated) return; // another document was loaded: what it shows is new
  const sels = regionsOf(how), win = Math.min(5000, Math.max(1000, Math.round(st.gap * 2)));
  const now = Date.now(), firstBy = now + Math.min(30000, Math.max(5000, st.first * 4)), until = now + 30000;
  for (;;) {
    const m = await gw.session.mutInfo(act.t, sels);
    if (m.n > 0 && m.quiet >= win) return;
    if (m.n === 0 && Date.now() >= firstBy) throw new StepFail(`the page did not react to the step before step ${s.id}: nothing changed where it reads in ${Math.round((Date.now() - act.t) / 1000)} s, so what is there could be what was there before`);
    if (Date.now() >= until) throw new StepFail(`the part of the page that step ${s.id} reads kept changing for 30 s: nothing was read, because it was not finished`);
    await new Promise(r => setTimeout(r, 250));
  }
}

/** What a step did when it was recorded, in a few words, for a repair. */
function recordedAs(s: Step, params: Record<string, unknown>): string {
  const t = s.target ? renderTarget(s.target, params) : undefined;
  const what = t ? [t.role, t.name ? JSON.stringify(t.name) : t.text ? JSON.stringify(t.text) : "", t.within ? `in the item ${JSON.stringify(t.within)}` : t.near ? `under ${JSON.stringify(t.near)}` : ""].filter(Boolean).join(" ") : "";
  const did = s.kind === "type" ? `typed into ${what}` : s.kind === "select" ? `chose ${JSON.stringify(render(s.value || "", params))} in ${what}` : s.kind === "click" ? `clicked ${what}` : s.kind === "wait" && s.hover ? `hovered ${what}` : s.kind;
  const then = s.effect?.kind === "navigate" ? `, and the page went to ${s.effect.path ? render(s.effect.path, params) : "another page"}` : s.effect?.state ? `, and it became ${Object.entries(s.effect.state).map(([k, v]) => `${k}=${v}`).join(", ")}` : "";
  return what ? `When recorded it ${did}${then}. The page has changed since: find what does the same now (its label, place or kind may differ).` : "";
}

/**
 * How long a replay waits for a step's element or content before it gives up: about one and a half
 * times what the step took when recorded (that includes the model's time, so it errs long), at least
 * 1.5 s, at most 15 s; 3 s for a flow recorded before this was kept.
 */
export function patience(s: Step): number {
  return s.after_ms == null ? 3000 : Math.min(15000, Math.max(1500, Math.round(s.after_ms * 1.5)));
}

const PARAM = /\{\{\s*(?:json:)?[A-Za-z_][A-Za-z0-9_.]*\s*\}\}/;

/** Does a step put a param into the page (an address, typed text, a locator)? */
function usesParams(s: Step): boolean {
  return PARAM.test(JSON.stringify([s.url, s.text, s.value, s.target, s.for]));
}

/** The locators of a target that hold a {{param}}. */
function templated(t: Target): (keyof Target)[] {
  return (["name", "css", "text", "near", "within"] as const).filter(k => typeof t[k] === "string" && PARAM.test(t[k]!));
}

/** The values this run gives the params a text holds, joined. */
function paramValues(s: string, params: Record<string, unknown>): string {
  return [...s.matchAll(new RegExp(PARAM.source, "g"))].map(m => render(m[0], params)).join(" ");
}

function renderTarget(t: Target, params: Record<string, unknown>): Target {
  return Object.fromEntries(Object.entries(t).map(([k, v]) => [k, render(String(v), params)])) as Target;
}

export function place(output: Record<string, unknown>, value: unknown, into?: string): void {
  if (into) output[into] = value;
  else if (value && typeof value === "object" && !Array.isArray(value)) Object.assign(output, value);
  else output.value = value;
}

/** One model call for the broken step; returns the steps that replace it, or null. */
async function repairStep(gw: Ghostwright, recipe: Recipe, steps: Step[], i: number, why: string, params: Record<string, unknown>, saved: Record<string, unknown>, output: Record<string, unknown>): Promise<Step[] | NeedsReview | null> {
  const s = steps[i];
  const goal = s.goal || `${s.kind} step`;
  try {
    if (s.kind === "extract") {
      const props = s.output_schema?.properties ?? (s.how?.into ? { [s.how.into]: recipe.output.properties?.[s.how.into] } : recipe.output.properties);
      const sch = await toSchema(s.output_schema ?? { type: "object", properties: props, required: Object.keys(props || {}) });
      const { value } = await gw.modelExtract(goal, sch);
      const compiled = await compileExtract({ session: gw.session, id: s.id, goal, answer: value, schema: sch, captured: gw.session.captured, params });
      place(output, compiled ? compiled.value : value, undefined);
      const fresh: Step[] = compiled ? compiled.steps : [{ id: s.id, kind: "extract", from: "page", how: { model: true }, schema_ref: "output", goal, output_schema: sch.json }];
      if (s.save_as) {
        fresh[fresh.length - 1].save_as = s.save_as;
        const placed: Record<string, unknown> = {};
        place(placed, compiled ? compiled.value : value, fresh[fresh.length - 1].how?.into);
        saved[s.save_as] = placed;
        Object.assign(params, readLeaves(s.save_as, coerce(recipe.output, placed)));
        params["~origin." + s.save_as] = originOfUrl(gw.session.currentURL);
      }
      return fresh;
    }
    const vars: Record<string, string> = Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)]));
    const shown = gw.showVars(goal, vars);
    const note = P.REPAIR_NOTE(shown, why, recordedAs(s, params));
    const secrets = stepSecrets(gw, s.text || "");
    if (!secrets.length) {
      // the same way act() works (whole page, folded lists, menus that open), told what the step did before
      const ex = await gw.actCore(goal, vars, new Set(), note, params);
      if (!ex.ok || !ex.steps.length) return null;
      // a step that navigated must navigate again
      if (s.effect?.kind === "navigate" && !ex.steps.some(x => x.effect?.kind === "navigate" || x.kind === "navigate")) return null;
      ex.steps[0].id = s.id;
    if (s.after_ms != null) ex.steps[0].after_ms = s.after_ms;
      if (s.download) ex.steps[0].download = true;
      return ex.steps;
    }
    const view = await gw.view("page", 6000, false, 0, true);
    const d = (await gw.ask("repair", P.ACT_SYSTEM, P.actPrompt(shown, view.text, note))) as any;
    if (!d || d.action === "none") return null;
    // a secret goes into a field it was not recorded for only after review:
    // the repaired step is kept as a draft, and nothing is typed now
    if (d.action === "type" && secrets.length && d.id != null && gw.session.last?.byId.has(Number(d.id))) {
      const target = (await gw.session.locators(Number(d.id))) ?? {};
      if (!(s.kind === "type" && sameTarget(s.target, target))) {
        return new NeedsReview([{ ...s, target }], `the repaired step would type a secret into another field (${target.name || target.css || "?"})`);
      }
    }
    // a repair may type only the secrets the broken step typed
    const ex = await gw.execute(d, vars, goal, params, new Set(secrets));
    if (!ex.ok || !ex.steps.length) return null;
    ex.steps[0].id = s.id;
    if (s.after_ms != null) ex.steps[0].after_ms = s.after_ms;
    if (s.download) ex.steps[0].download = true;
    return ex.steps;
  } catch (e) {
    gw.tracer.write("repair", { step: s.id, status: "failed", reason: (e as Error).message });
    return null;
  }
}
