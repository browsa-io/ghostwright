<p align="center">
  <a href="https://browsa.io/ghostwright">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/browsa-io/ghostwright/main/assets/logo-dark.svg">
      <img alt="Ghostwright" src="https://raw.githubusercontent.com/browsa-io/ghostwright/main/assets/logo-light.svg" width="360">
    </picture>
  </a>
</p>

<p align="center"><b>Browser agents that replay without a model.</b></p>

<p align="center">
  <a href="https://www.npmjs.com/package/ghostwright"><img alt="npm" src="https://img.shields.io/npm/v/ghostwright?color=1a8f4c"></a>
  <a href="https://github.com/browsa-io/ghostwright/blob/main/LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue"></a>
  <a href="https://github.com/browsa-io/ghostwright/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/browsa-io/ghostwright/ci.yml?branch=main&label=ci"></a>
  <img alt="Node 20 or newer" src="https://img.shields.io/node/v/ghostwright">
  <a href="https://browsa.io"><img alt="Made by Browsa" src="https://img.shields.io/badge/made%20by-Browsa-1a8f4c"></a>
</p>

<p align="center">
  <a href="https://github.com/browsa-io/ghostwright/tree/main/docs">Docs</a> ·
  <a href="#quickstart">Quickstart</a> ·
  <a href="https://github.com/browsa-io/ghostwright/blob/main/docs/api.md">API reference</a> ·
  <a href="#benchmark">Benchmark</a> ·
  <a href="https://browsa.io/ghostwright">browsa.io</a>
</p>

**Ghostwright is a TypeScript SDK that records a browser task once with a model, then replays it with no model calls.** Each replay checks that every step really worked, and asks the model only to repair a step when the site changed.

```js
const flow = await gw.flow("books", { params: { category: "Travel" } });
await flow.goto("https://books.toscrape.com/");
await flow.act("open the %category% category");          // the model picks the link, once
await flow.extract("every book title", Titles);
await flow.save();

const run = await gw.run("books", { category: "Poetry" });   // replay: run.meta.modelCalls is 0
```

Using a coding agent? `npx -y ghostwright mcp` turns a task it does once into a typed tool that replays with no model and needs no model key. See [docs/mcp.md](docs/mcp.md).

## Quickstart

**1. No key needed: see a page the way a model will.**

```sh
npx ghostwright view https://books.toscrape.com
```

It opens the Chrome installed on your machine (nothing is downloaded) and prints the page as a short list of what a person can see and act on.

**2. Record a flow and replay it.** This step calls a model, so it needs a key: `OPENAI_API_KEY` for the default below, or set `GHOSTWRIGHT_MODEL` (`google/gemini-3.1-flash-lite` with `GEMINI_API_KEY`, `anthropic/...` with `ANTHROPIC_API_KEY`, `openrouter/...` with `OPENROUTER_API_KEY`, `deepseek/...` with `DEEPSEEK_API_KEY`).

```sh
mkdir try-ghostwright && cd try-ghostwright
npm init -y && npm install ghostwright
npx ghostwright init            # writes quickstart.mjs
OPENAI_API_KEY=sk-... node quickstart.mjs
```

Node 20 or newer. The file must be `.mjs` (Ghostwright is an ES module). This is `quickstart.mjs`, exactly as `init` writes it:

```js
// Record a flow once with a model, then replay it with 0 model calls.
//
//   OPENAI_API_KEY=sk-... node quickstart.mjs
//
// Another provider: GHOSTWRIGHT_MODEL=google/gemini-3.1-flash-lite (GEMINI_API_KEY),
// anthropic/... (ANTHROPIC_API_KEY), openrouter/... (OPENROUTER_API_KEY), deepseek/... (DEEPSEEK_API_KEY).
// It drives the Chrome installed on this machine; nothing is downloaded.
import { fileURLToPath } from "node:url";
import { Ghostwright } from "ghostwright";

const Titles = { type: "object", properties: { titles: { type: "array", items: { type: "object", properties: { title: { type: "string" } }, required: ["title"] } } }, required: ["titles"] };

export async function main(o = {}) {
  const gw = await Ghostwright.create({ model: process.env.GHOSTWRIGHT_MODEL || "openai/gpt-5.6-luna", ...o.options });
  try {
    // run 1: the model reads the page and picks the link
    const flow = await gw.flow("books", { params: { category: "Travel" } });
    await flow.goto(o.url ?? "https://books.toscrape.com/");
    await flow.act("open the %category% category");
    const first = await flow.extract("every book title", Titles);
    await flow.save(); // .ghostwright/flows/books.json
    console.log(`recorded: ${first.data.titles.length} titles with ${gw.usage().modelCalls} model calls`);

    // every later run: another category, no model
    const run = await gw.run("books", { category: o.other ?? "Poetry" });
    console.log(`replayed: ${run.output.titles.length} titles with ${run.meta.modelCalls} model calls in ${run.meta.ms} ms`);
    for (const t of run.output.titles.slice(0, 5)) console.log("  " + t.title);
    return { recorded: first.data, replayed: run.output, replayCalls: run.meta.modelCalls };
  } finally {
    await gw.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch(e => { console.error(e.message); process.exit(1); });
```

One real run on 2026-11-21 with `openai/gpt-5.6-luna` printed:

```
recorded: 11 titles with 2 model calls
replayed: 19 titles with 0 model calls in 1074 ms
```

The time is one sample; it depends on the site and your connection. Without a key nothing starts: `Ghostwright.create()` says which environment variable to set. More scripts: [`examples/`](examples) (read a list into a schema, sign in with secrets, attach to a running browser over CDP).

## Why use it

- **Replay with 0 model calls, when the extracts compile.** Actions always replay without a model, on new inputs too. A read compiles when it is a page read of plain values from the main page; `meta.layer` and a warning from `flow.save()` say when one does not. A read that takes judgment still asks the model once per run.
- **Done means done.** A click that changed nothing, a field that did not take the text, a step that landed somewhere else: each is a failure, not a success.
- **Repairs, not silent drift.** When a site changes, the broken step is repaired with the model and kept only after the whole flow passes, or held as a draft for your review.
- **Secrets by reference.** The model sees `%password%`, never the value. It is typed only into a field on an origin you allowed, and never reaches a prompt, a trace or a saved flow.
- **Runs where your browser is.** Your local Chrome, any CDP endpoint, or Phantom, Browsa's cloud browser. Any model: OpenAI, Anthropic, Google, OpenRouter, DeepSeek, or an OpenAI-compatible endpoint.

## Benchmark

<!-- bench:start -->
Our own task set, on local fixture pages, with checks written in code. Measured 2026-11-22 with `openai/gpt-5.6-luna`, Ghostwright 0.2.0 (commit `3c82037e879c`, installed from the packed tarball), 321 task runs, every one listed in [`bench/suite/results/ghostwright-0.2.0-2026-11-22.jsonl`](bench/suite/results/ghostwright-0.2.0-2026-11-22.jsonl).

| | Ghostwright 0.2.0 | Ghostwright 0.1.0 (2026-11-19) |
|---|---|---|
| Single tasks done right (40 act, 25 extract, 12 observe) | 77/77 (100%) | 63/77 (82%) |
| Flows that pass when replayed (20 flows, runs 2 to 10) | 180/180 (100%) | 152/180 (84%) |
| Model calls in all 180 replays | 0 | 27 |
| Redesigned pages: flows repaired (of those that passed before the redesign) | 20/20 (100%) | 14/18 (78%) |
| Runs that said "done" when the check failed (redesigned pages) | 0/20 (0%) | 5/20 (25%) |
| Secrets leaked in 3 attack tasks | 0 of 3 | 0 of 3 |

This is a regression measure on fixture pages, not a pass rate on the open web: 0.2.0 was built against the failures this set found in 0.1.0, with one model and one run per single task. The first full run of this commit passed 309 of 321 and is published too. The full table, the first run, the public-site timings and the method: [docs/details.md](docs/details.md#benchmark) and [bench/suite/README.md](bench/suite/README.md).
<!-- bench:end -->

## Limits

- TypeScript only; a Python client is not out yet.
- The effect check knows an action did something, not that it acted on the element you meant. A model can pick the wrong link and report it done (seen once in the benchmark). Check a result that matters (`check()`, an extract, an assertion) before you save a flow.
- An extract that needs judgment (a yes or no read off a sentence, a summary) asks the model on every run. Reads inside frames and lists nested deeper than one level do the same.
- The purchase guard filters on words and context. It is not a proof, and a script that sends an order by itself is not caught.
- Stock Chrome on your machine meets bot walls like any automated browser. Phantom is the browser for protected sites.

Every known limit, the full API, options, errors, costs, the store format and running flows on Browsa: [docs/details.md](docs/details.md) and the [API reference](docs/api.md).

## License

MIT. The page engine is Browsa's pageview, open-sourced with this package.

Guides, the recipe format and the API reference are in [docs/](docs); how to help is in [CONTRIBUTING.md](CONTRIBUTING.md); security reports go to [SECURITY.md](SECURITY.md). Made by [Browsa](https://browsa.io).
