# Record once, replay without a model

A flow is a list of steps you describe in plain words. The first run uses a model to find each element and read each value. What worked is saved as a recipe (a JSON file). Every later run replays the recipe with the same checks. Actions replay with no model; an extract does when it compiled to a page read (see below), so a flow whose extracts all compiled replays with 0 model calls and no tokens.

```js
import { Ghostwright } from "ghostwright";

const gw = await Ghostwright.create({ model: "openai/gpt-5.6-luna" }); // OPENAI_API_KEY

// run 1: record
const flow = await gw.flow("books", { params: { category: "Travel" } });
await flow.goto("https://books.toscrape.com/");
await flow.act("open the %category% category");
await flow.extract("every book title", {
  type: "object",
  properties: { titles: { type: "array", items: { type: "object", properties: { title: { type: "string" } } } } },
});
await flow.save();                       // .ghostwright/flows/books.json

// every later run: replay
const run = await gw.run("books", { category: "Poetry" });
console.log(run.output.titles.length, run.meta.modelCalls);   // 0 here: this extract compiles
await gw.close();
```

From a terminal: `npx ghostwright run books category=Poetry` (no model configured: a broken step fails instead of being repaired), `npx ghostwright list`, `npx ghostwright rollback books`.

## Params

`params` names the values that change between runs. `%category%` in an instruction is shown to the model as a name; the value is filled in when the step runs. In the saved recipe the value becomes `{{category}}` wherever it appeared: typed text, an address, an element's name, the path a click went to. A step whose element is named by a param must match with this run's value: `{ category: "Nonexistent" }` fails, it never falls back to the item that was recorded.

## A value read in one step, used in a later step

A read's values can be used by the steps after it: read an invoice number from a table and type it into a filter, open its page, or choose the option that matches a price you read.

```js
const flow = await gw.flow("invoice");
await flow.goto("https://app.example/invoices");
const r = await flow.extract("the invoices table", Invoices);   // r.refs: ["%saved.s2.rows.0.invoice%", ...]
await flow.do({ action: "type", id: 7, text: "%saved.s2.rows.0.invoice%" });
await flow.goto("https://app.example/invoices/%saved.s2.rows.0.invoice%");
await flow.save();
```

- **Placeholder:** `%saved.<step>.<path>%`, the same `%...%` form as `%param%`. `<step>` is the id of the read (`s2`), `<path>` is where the value is in what the read returned, dots and list positions included (`invoice`, `rows.0.invoice`). `extract()` lists the placeholders of its values in `refs` (at most 50); in the MCP server `read` does. The model of `act()` sees the value, never the placeholder.
- **Recording:** a type step's text, a select step's option, an address opened (`goto`, or the address and path a click went to), and the locators of a step (so a click on a link named by the value) are saved as `{{saved.<step>.<path>}}` when you wrote the placeholder, or on their own when the whole typed text or option equals the value, or when a clicked element's name or a chosen option contains the value as a whole token and it is identifier-like (3 or more characters with a digit: a link named `Download INV-4821` after a read returned `INV-4821` is saved as `Download {{saved.s3.invoice}}`; a short or digit-free value in a name stays literal), or the value is a whole path segment or whole query value of the address (`45` is not found in `145`, `45.50` or `total 45`; the host is never touched). Inside longer text the value stays literal unless you wrote `%saved...%`. Each automatic reference is named in the `do`/`act` reply (which read, which value) and in the `save` warnings; `do(action, { literal: true })` (MCP `do` with `literal: true`) keeps the literal on that call. A param with the same value wins, and params in addresses follow the same whole-segment rule. Only values of two or more characters, strings and numbers; the first read's value wins when two reads returned the same text. The read step is saved with `save_as: "<step>"`.
- **Replay:** the reference is filled in from what the read returned in this run, as the caller sees it in the output (`20` for "In stock (20 available)" read as a number, `53.74` for "£53.74"; for a string field the page text). In an address the value is percent-encoded (`x/../admin?a#` stays one path segment) when it is one segment or one query value. When the reference is the whole address (`goto("%saved.s2.link%")`), the value is the address: a full address or a path starting with `/`, resolved against the current page; it must stay on the origin of the page it was read on, or be on a host the allow-list (`allowedOrigins`, `--allow-domain`) names, otherwise the step fails saying which host was refused (not repaired). In typed text it is plain text and is never expanded as a secret or param token. A click whose target is named by the value must match this run's value, as for a param.
- **On Browsa:** `push()` sends the reference as a twin read (`{{<step>_ref.<path>}}`, a string or untyped field: the page text) or `{{_extracts.<step>.<path>}}` (an integer field, or a read by pattern, `pick`, `nested`: the model's value), and the read stays in the run's output. A number field, a reference that is the whole address (or starts one) and a twin name that would collide are not pushed (`local_only`, with the reason). An assertion after the read fails the run when the value is empty, as `read_missing` does locally: the run ends `invalid_output` with the assertion in its message, 0 credits. A click on a name that several elements share: a local replay fails (`N elements match name "x" ... and the step needs one`); Browsa's replay clicks the first visible match (the first of the first five, in page order) unless the run asks for strict targets.
- **Warnings:** a clicked element name or a chosen option that carries an identifier-like token (3 or more characters with a digit: `INV-100`, `4521`) that came from no param and no reference is saved as that exact value; the `do` reply and the `save` warnings say so in one line per step, with what to do (discard, learn again and this time `read()` the value that appears in the name, then click the element, or pass it as an input). Typed text is not flagged. On replay, a click or option that is not found and was recorded that way says so in the error. `literal: true` on `do` does not silence it. An action or address that failed while recording is listed in the `save` warnings too.
- **Reading an address:** a read of an address compiles to a page read when the value is the text of one element (a path or a full address) or the `href` of a link (the full address, or the path the view shows); an address that is part of an element's text or put together from several does not compile, and a replay without a model has no value for it: the step that uses it fails with `read_missing` (over MCP the skill first returns `needs_read`).
- **Failure:** when the read gave nothing in this run (the page changed so it returned no such value, it was optional and failed, or it did not compile and has no model) the step that uses it fails with `FlowError` `read_missing`, naming both steps ("step s5 ... uses "invoice", the value step s3 reads, but ..."). It is not repaired: nothing is typed.

## Upload

A file is an input of the flow: a param that holds a path. `flow.do({ action: "upload", id, files: ["%doc%"] })` (through the MCP server: `do` with `action: "upload"` and `path: "%doc%"`) puts that file in the page's file input (when the element is not a file input but a button that opens the file chooser, it is clicked and the chooser answered; one that opens no chooser fails) and saves a step `{ "kind": "type", "upload": true, "text": "{{doc}}", target }`. The flow never holds a path or file content: a literal path that is not a param is refused with the reason, nothing is uploaded.

On every upload, when recording and on replay, the file must exist, be a readable regular file, be at most 50 MB, and lie inside the working folder (symbolic links are followed first). Another folder needs `allowUploadOutsideCwd: true` (`--allow-upload-outside-cwd` on the command line). A file that fails is `FlowError` `upload_refused` on replay, not repaired. After the upload the input is read back: a page that cleared it or took another file fails the step.

## Download

A step whose action starts a download (a click, or an address that downloads) is saved with `download: true`. On replay the step waits for the download to finish, saves it, and the run lists it:

```js
const run = await gw.run("invoice", { doc: "receipt.pdf" });
run.downloads   // [{ path: "/abs/.ghostwright/downloads/invoice/invoice-B-2077.txt", name: "invoice-B-2077.txt", size: 15, url: "https://app.example/dl?no=B-2077" }]
```

- **Where:** `<store>/downloads/<flow>/` (`.ghostwright/downloads/<flow>/`), or `run(name, params, { downloadDir })` (`--downloads <dir>` on the command line and the MCP server).
- **Name:** the server's file name, made safe: no folders, no leading dot, at most 200 characters (the extension is kept when a long name is cut); a name already in the folder gets `-1`, `-2`, never overwrites it.
- **Which downloads:** every tab of the browser context is watched, so a download that opens in a new tab counts. A download that starts within 1.5 s after a click that moved the page nowhere (a script-made blob link, a delayed `location.href`, a fetch then a link click) is the step's too, and the step is saved with `download: true`; a download that begins later, before the next action or `save`, is claimed by the last click or address: that step is saved with `download: true` and `download_after_ms` (how long after the step it began), and a replay waits for the start twice that, at least 5 s, at most 60 s. A download that begins after the next action or `save` is not seen, so a page that starts the file much later leaves the step without it. To be sure, pass `download: true` to `do` (MCP `do` too): recording waits for the download to begin and finish (up to the `downloadTimeoutMs` of `Ghostwright.create`, default 60 s), fails the action if none comes, and saves the step with the measured delay; `save` right after is then safe. A download the page starts itself (a timer) before the next action is attributed to the last step, whatever that step was. While recording, a navigation whose download has a slow body no longer fails as a navigation error after 60 s.
- **Failure:** a download that fails, or is not finished `downloadTimeoutMs` after its step started (default 60 s; for a click and for a navigation alike, a navigation still waiting is stopped), cancels and fails the run with `FlowError` `download_failed` and saves nothing; a step that started no download within 5 s (or twice `download_after_ms` when recorded later) fails as `site_changed`. Neither is repaired by a model.
- The content is not checked: a download that finishes is saved whatever it holds.

## What a replay does for each step

1. **Finds the element** with every locator the step recorded, together:
   - what names it: its role and name, its text, a selector by id or attribute;
   - what tells it apart from controls named alike: the text of its own item (`within`: "Model A 13-inch…" for one of four "Compare" boxes) and the heading before it (`near`);
   - where it was: an `nth-of-type` selector, the XPath. Position only breaks a tie that is left. It never decides for an element that has a name, so after a reorder the step finds the same item in its new place, and when the item is gone the step fails instead of acting on its neighbour.
   An element that comes late is waited for before the step fails: about one and a half times what the step took when recorded (`after_ms` in the recipe), at least 1.5 s, at most 15 s.
2. **Acts with real input** (mouse and key events from the browser), after checking that nothing covers the element.
3. **Checks the effect**, not the absence of an error:
   - a click must change the page or send a request; one that left the page as it was is a failure;
   - a field is read back after typing and must hold the text;
   - a step that navigated when recorded must navigate again, to the same path (digits and param parts may differ);
   - a toggle must end up in the state it took when recorded (open, checked, pressed); one already in that state is not clicked again;
   - a link that opens a new tab is followed into that tab (`followNewTabs: false` stays put);
   - a JavaScript dialog the step opened when recorded is answered as it was then; one the flow has no answer for fails the step.
4. **Repairs** a step that failed, with a model if one is configured: the model gets the step's goal, what it did when recorded, and the page as it is now. An instruction that took several actions is repaired as a whole (its steps are replaced together). Each step may be repaired once per run (`flow.save({ maxRepairs })` or `run(name, params, { maxRepairs })` sets a lower cap). The repaired recipe becomes the new version only after the whole run passed, and only when it differs from the version it repaired; `gw.rollback(name)` goes back.

A repair waits for your review as a draft (`run().draft`, then `gw.promote(name)`) when it goes to a host the flow never used, or when the flow types secrets. A step a safety guard refused is never repaired another way: the run fails with `FlowError` `blocked`. With no model configured nothing is ever repaired: a broken step is `FlowError` `site_changed`.

## Extracts that need no model

After a model extract in a flow, Ghostwright tries to build a reader that needs no model, in this order:

1. the JSON the page fetched while you worked (replayed as an in-page `fetch`, `GET` only),
2. JSON embedded in the page (`__NEXT_DATA__`, `application/ld+json`),
3. CSS selectors, for values that are elements of their own,
4. a selector plus a pattern, for values that are a part of an element's text ("Kestrel Sling — $45", "Guests: 3"). The pattern is held in place by the label and punctuation around the value, never by another value or a digit.

Shapes that compile by 3 and 4: one object of plain values, a list of such objects (each may hold one more list of such objects), or a list of plain values, read from the main page (not from inside a frame). A table read also saves the header of each column it reads and checks it on replay: reordered columns fail the step (and are repaired) instead of returning another column's values.

A reader is kept only when it reads back exactly the model's answer (typography and text the view cut short aside). `meta.layer` says which was kept: `fetch`, `page_json`, `css` (3 and 4), or `model` when none fit. An extract that stays `model` asks the model on every run, and `flow.save()` warns about it. Answers that take judgment ("is it in stock?" as yes or no) do not compile.

A read of a part of the page that changed after the action before it (a result that replaces the old one after a delay, rows that fill in, a next page) saves how long that took (`meta.read_settle`). On replay it waits first for that part to change since the run's action (up to 5 s, or four times the wait recorded for the first change, at most 30 s; then the step fails with "the page did not react to the step before"), then for it to stay still for twice the longest pause between the recorded changes (at least 1 s, at most 5 s), and in all for at most 30 s. The wait is judged by changes to the page's DOM (nodes added, removed or their text), not by a loading label or a request, so a page with neither is covered. Rows that arrive further apart than that window are read partly, and the run still says ok: a recording made on a fast page has a window of 1 s, so a page whose rows then come more than about a second apart gives a short list. `save` warns when a read's part of the page filled in over time. A read after an action that loaded another page does not wait this way.

On replay a compiled reader reads the page as it is now, so the next run returns new data in the same layout. When the layout changed and the reader finds nothing, the step fails and is repaired like any other.

## Run report

`run(name, params, { report: "run.html" })`, or `ghostwright run <flow> --report run.html`, writes one self-contained HTML file for the run: inline CSS, no script, no font or image from the network; it opens from disk, is dark, and reads on a phone. `RunResult.report` is its absolute path. A run that fails writes it too, then throws as before.

- Top: flow and version, inputs (a secret appears by name, never its value; any secret value found anywhere in the file is scrubbed), the outcome (`ok`, or the error code and message), time, model calls, cost (`$0` with no model call), downloads.
- One row per step, in order: kind, what it targeted, the value typed, chosen or opened with references and params filled in (a secret as `%name%`), how it ended (`ok`, `repaired by the model`, `failed`, or skipped), its time and layer. A read shows what it returned (a list of more than 10 is cut, with its count; 3000 characters at most). A failed step shows the full reason and the page it was on (address, title, the text view the model would read).
- Every text is scrubbed of secret values (plain, escaped, encoded) one value at a time, then HTML-escaped, then put in the page; the built file is never searched and replaced. A secret is shown as `%name%` as declared; a download step names the file it saved; an upload step is an `upload` row.
- The file: a report of ours is replaced; a file that is not a Ghostwright report, a folder and a symbolic link are never written over. When the report cannot be written (that, a path under a file, a read-only folder) the run is not affected: `RunResult.report` is absent, `reportError` says why (a failed run's error carries it too), the CLI prints `report not written: <reason>` on stderr, and the MCP result has `report_error` and no `report`.
- `reportShots: true` (`--report-shots`) adds a JPEG of the viewport after each step, embedded in a closed `details` (open for a failed step) (about 25 KB each). It costs replay time, so it is off by default: about 10 to 35 ms a step in our measurements (a 6-step flow on a local fixture site, local headless Chrome, median of 5 to 7 replays; the range is two measurements on different machine loads). A run that has any declared secret or one-time code takes no screenshot at all, whatever the page shows: a picture cannot be checked for a secret (an iframe, a canvas and a shadow tree all draw pixels no text check sees). The report says "no screenshots: this run has secrets" at the top and on each row where a picture would be. Limits of the scrubbing: a secret that is also part of ordinary words is replaced inside them, case-insensitively (secret `ice` turns "invoice" into "invo%pw%"); a secret the page splits across several elements is not recognised in the page text. What it cannot show: the page shown for a failed step is the text view, not a picture, unless `reportShots` is on; a step's time is the step as a whole (a download wait included); a read that needs the caller (`needs_read`) is listed as skipped.

## Results

`run()` returns `{ output, version, steps, repaired, promoted?, draft?, downloads?, meta }`; `downloads` lists the files download steps saved (see above). `meta.modelCalls` is 0 for a replay that needed no repair. `steps` says, per step, how it ran (`replay`, `fetch`, `page_json`, `css`, `model`, `repair`) and how the element was found (`by`).

Each recording and run writes `.ghostwright/traces/<flow>-<run>.jsonl`, one line per step, secrets scrubbed.

## Measured

The [benchmark](../bench/suite/README.md) runs 20 multi-step flows 10 times each and then again on redesigned pages, and reports how many replays needed a model and how many redesigns were repaired.
