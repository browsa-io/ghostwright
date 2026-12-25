// The run report: one self-contained HTML file (inline CSS, no script, no network) that shows what a run
// did. Everything that came from a page or an input is escaped; the caller scrubs secret values first.

import { closeSync, constants, lstatSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";
import { dirname } from "node:path";

/** One step of a run as the report shows it. */
export interface ReportStep {
  id: string;
  kind: string;
  /** what it targeted, in words a person would use */
  name?: string;
  /** what was typed, chosen or opened, resolved; a secret as %NAME% */
  value?: string;
  status: "ok" | "repaired" | "failed" | "skipped";
  layer?: string;
  ms: number;
  /** why a step failed (or the repaired one broke) */
  reason?: string;
  /** a failed step: the page it was on (address, title, text view) */
  page?: string;
  /** what a read returned */
  returned?: unknown;
  /** JPEG after the step, base64 */
  shot?: string;
  /** why there is no picture although pictures were asked for */
  noShot?: string;
  /** a download step: the files it saved */
  saved?: string[];
}

export interface ReportData {
  flow: string;
  version?: number;
  inputs: Record<string, unknown>;
  /** secret names: never their values */
  secretNames: string[];
  error?: { code: string; message: string; step?: string };
  ms: number;
  modelCalls: number;
  usd: number;
  downloads: { name: string; size: number }[];
  steps: ReportStep[];
  /** screenshots were asked for and not taken: why */
  noShots?: string;
}

/** the exact start of every report: a file that does not begin with it is not ours and is never overwritten */
export const MARKER = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="generator" content="ghostwright run report">`;

/**
 * Every text of the report, scrubbed one value at a time (never the built HTML): `scrub` is the secrets' own, which knows a
 * value plain, escaped, encoded or in part. Pictures are not text and pass through.
 */
export function scrubReport(d: ReportData, scrub: (s: string) => string): ReportData {
  const deep = (x: unknown): unknown => (typeof x === "string" ? scrub(x) : Array.isArray(x) ? x.map(deep) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, v]) => [scrub(k), deep(v)])) : x);
  const { steps, secretNames, ...rest } = d;
  return { ...(deep(rest) as object), secretNames, steps: steps.map(({ shot, ...x }) => ({ ...(deep(x) as ReportStep), shot })) } as ReportData;
}

const esc = (s: unknown) => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const secs = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);
const LIST_MAX = 10, TEXT_MAX = 3000;

/** A returned value as text: a list longer than 10 is cut with its count; the whole is cut at 3000 characters. */
export function preview(v: unknown): string {
  const t = JSON.stringify(v, (_k, x) => (Array.isArray(x) && x.length > LIST_MAX ? [...x.slice(0, LIST_MAX), `... ${x.length - LIST_MAX} more, ${x.length} in all`] : x), 2) ?? "";
  return t.length > TEXT_MAX ? t.slice(0, TEXT_MAX) + "\n... cut" : t;
}

const CSS = `:root{color-scheme:dark}*{box-sizing:border-box}body{overflow-wrap:anywhere;margin:0;background:#0d1117;color:#d7dde4;font:15px/1.5 system-ui,sans-serif;padding:16px;max-width:980px;margin:0 auto}
h1{font-size:20px;margin:0 0 4px;overflow-wrap:anywhere}.sum{background:#161b22;border:1px solid #2a313a;border-radius:8px;padding:12px 14px;margin-bottom:16px}
.out{font-weight:600}.ok{color:#3fb950}.bad{color:#f85149}.fix{color:#d29922}.mut{color:#8b949e}
dl{display:grid;grid-template-columns:max-content 1fr;gap:2px 12px;margin:8px 0 0}dt{color:#8b949e}dd{margin:0;overflow-wrap:anywhere}
.s{background:#161b22;border:1px solid #2a313a;border-left:4px solid #3fb950;border-radius:8px;padding:10px 14px;margin:0 0 10px}
.s.failed{border-left-color:#f85149}.s.repaired{border-left-color:#d29922}.s.skipped{border-left-color:#8b949e}
.h{display:flex;flex-wrap:wrap;gap:4px 10px;align-items:baseline}.k{font-family:ui-monospace,monospace;color:#8b949e}.n{font-weight:600;overflow-wrap:anywhere}.t{margin-left:auto;color:#8b949e}
pre{background:#0d1117;border:1px solid #2a313a;border-radius:6px;padding:8px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;margin:6px 0 0;max-height:320px;font-size:13px}
summary{cursor:pointer;color:#8b949e;margin-top:6px}code{overflow-wrap:anywhere}img{max-width:100%;height:auto;border:1px solid #2a313a;border-radius:6px;margin-top:8px;display:block}
@media(max-width:600px){body{padding:10px}.t{margin-left:0}dl{grid-template-columns:1fr}dt{margin-top:4px}}`;

export function buildReport(d: ReportData): string {
  const ok = !d.error;
  // the failed step as its row names it, and its reason once; the SDK's own message is not changed
  const bi = d.error?.step ? d.steps.findIndex(s => s.id === d.error!.step && s.status === "failed") : -1;
  const top = d.error && (bi >= 0 && d.steps[bi].reason ? `${d.error.code}: step ${bi + 1}, ${d.steps[bi].kind} ${d.steps[bi].name || d.steps[bi].id}: ${d.steps[bi].reason}` : `${d.error.code}: ${d.error.message}`);
  const inputs = Object.entries(d.inputs);
  const row = (k: string, v: string) => `<dt>${esc(k)}</dt><dd>${v}</dd>`;
  const sum = [
    row("Inputs", inputs.length ? inputs.map(([k, v]) => `<code>${esc(k)}</code> = <code>${esc(typeof v === "string" ? v : JSON.stringify(v))}</code>`).join("<br>") : '<span class="mut">none</span>'),
    ...(d.secretNames.length ? [row("Secrets", d.secretNames.map(n => `<code>%${esc(n)}%</code>`).join(", ") + ' <span class="mut">(values never shown)</span>')] : []),
    ...(d.noShots ? [row("Screenshots", esc(d.noShots))] : []),
    row("Time", secs(d.ms)),
    row("Model calls", String(d.modelCalls)),
    row("Cost", d.modelCalls ? `$${d.usd.toFixed(4)}` : "$0 (no model)"),
    ...(d.downloads.length ? [row("Downloads", d.downloads.map(f => `${esc(f.name)} <span class="mut">${f.size} bytes</span>`).join("<br>"))] : []),
  ].join("");
  const steps = d.steps.map((s, i) => {
    const cls = { ok: "ok", repaired: "fix", failed: "bad", skipped: "mut" }[s.status];
    const word = { ok: "ok", repaired: "repaired by the model", failed: "failed", skipped: "skipped (optional)" }[s.status];
    return `<section class="s ${s.status}"><div class="h"><span class="k">${i + 1}. ${esc(s.kind)}</span><span class="n">${esc(s.name || s.id)}</span><b class="${cls}">${word}</b><span class="t">${esc(s.id)} &middot; ${secs(s.ms)}${s.layer ? ` &middot; ${esc(s.layer)}` : ""}</span></div>`
      + (s.value !== undefined ? `<div>value: <code>${esc(s.value)}</code></div>` : "")
      + (s.reason ? `<div class="${s.status === "failed" ? "bad" : "mut"}">${s.status === "repaired" ? "it broke: " : ""}${esc(s.reason)}</div>` : "")
      + (s.page ? `<div class="mut">the page showed:</div><pre>${esc(s.page)}</pre>` : "")
      + (s.returned !== undefined ? `<div class="mut">returned:</div><pre>${esc(preview(s.returned))}</pre>` : "")
      + (s.saved?.length ? `<div>saved: ${s.saved.map(f => `<code>${esc(f)}</code>`).join(", ")}</div>` : "")
      + (s.noShot ? `<div class="mut">${esc(s.noShot)}</div>` : "")
      + (s.shot ? `<details${s.status === "failed" ? " open" : ""}><summary>screenshot</summary><img alt="the page after step ${i + 1}" src="data:image/jpeg;base64,${s.shot.replace(/[^A-Za-z0-9+/=]/g, "")}"></details>` : "")
      + "</section>";
  }).join("\n");
  return `${MARKER}<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(d.flow)} - run report</title><style>${CSS}</style></head><body>
<div class="sum"><h1>${esc(d.flow)}${d.version ? ` <span class="mut">v${d.version}</span>` : ""}</h1>
<div class="out ${ok ? "ok" : "bad"}">${ok ? "ok" : esc(top)}</div><dl>${sum}</dl></div>
${steps || '<p class="mut">no step ran</p>'}
</body></html>
`;
}

/**
 * Writes the report. A file that is there and is not one of ours (no MARKER near its start), a directory and a symbolic link
 * are never written over; a report of ours is replaced. Returns why it was not written, or undefined.
 */
export function writeReport(file: string, html: string): string | undefined {
  try {
    let st; try { st = lstatSync(file); } catch { /* not there yet */ }
    if (st?.isSymbolicLink()) return `${file} is a symbolic link; it is not followed`;
    if (st?.isDirectory()) return `${file} is a folder`;
    if (st) {
      const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)), head = Buffer.alloc(1024);
      const n = readSync(fd, head, 0, 1024, 0); closeSync(fd);
      if (!head.subarray(0, n).toString("utf8").startsWith(MARKER)) return `${file} is there and is not a Ghostwright report; it was not overwritten`;
    }
    mkdirSync(dirname(file), { recursive: true });
    const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), 0o600);
    try { writeSync(fd, html); } finally { closeSync(fd); }
  } catch (e) { return (e as Error).message; }
  return undefined;
}
