# Changelog

## 0.5.0 (2026-12-24)

- **Visual run report.** One self-contained HTML file that shows what a run did: `run(name, params, { report: "run.html" })`, `ghostwright run <flow> --report run.html`, and for the MCP server `ghostwright mcp --reports <dir>` (one file per skill call; the skill result carries its path as `report`). Inputs (secrets by name only), outcome or error code and message, time, model calls, cost, downloads, then one row per step: kind, target, value typed or chosen (references and params resolved, secrets hidden), ok / repaired by the model / failed, time, a read's result (lists cut with a count), and for a failed step the full reason and the page it was on. A failed run writes it too. No script, no network, dark, readable on a phone; page and input text is escaped. `reportShots: true` / `--report-shots` adds a small JPEG per step (closed `details`); it costs replay time (about 10 to 35 ms a step in our measurements), so it is opt-in, and a run that has any declared secret takes none (a picture cannot be checked for one; the report and, for `mcp`, the startup log say so). Secret values are scrubbed from each text before it is escaped; the file is never written over a file that is not a Ghostwright report, a folder or a symbolic link, and a report that cannot be written is said (`reportError`, `report not written:`, MCP `report_error`) without changing the run. New: `RunOptions.report`, `RunOptions.reportShots`, `RunResult.report`. A flow's replay is unchanged without the option. Tests: `test/unit/report.test.ts`, `test/e2e/report.test.ts`. See `docs/record-replay.md`.

## 0.4.2 (2026-12-24)

- **MCP `save` does not save a flow with inputs that hardwires a value from the page.** Agents read the identifier warning ("step s2 is saved with the exact value "INV-100"") and saved anyway, so the skill worked for one customer only. Now, when the flow has at least one param and a clicked name or chosen option carries an identifier-like token that came from neither a param nor a read, `save` returns a not-saved result (an error, nothing saved, the recording stays open) that lists each step and the two ways out: record it again so the value comes from the page (`discard`, then `learn` again with the same params, repeat the steps, `read()` the value that appears in the name, then click the element; one recorded step cannot be replaced alone), or `save` again with `accept_literals: true` when the value is the same for every input. A flow with no params saves as before. To make that way out work, a clicked element name or chosen option that contains a value an earlier read returned as a whole token, when the value is identifier-like (3 or more characters with a digit), is now saved with the reference in place of the token (`Download INV-4821` becomes `Download {{saved.s3.invoice}}`), reported in the `do` reply like other automatic references; `literal: true` keeps the literal; a short or digit-free value in a name stays literal; typed text keeps the whole-value rule. Replays render the name from the run's read; `push()` already translates references in locators. `Flow.save()` in the SDK is unchanged: it keeps the warning and does not refuse. Tests: `test/unit/mcp.test.ts`, `test/e2e/v04-gate.test.ts`.

## 0.4.1 (2026-12-24)

- **Fix to 0.4.0:** a reference to a value an earlier read returned typed the read's page text on replay ("In stock (20 available)", "£53.74"), but the recording had matched the read's output value (20, 53.74). It now types the output value, as the caller saw it. Where the page text and the output value are the same string nothing changes. Tests: `test/e2e/v04.test.ts`, `test/unit/cloud.test.ts`.
- A local replay that cannot find a click target named by a read value because several elements share the name says so (`N elements match name "x" ... and the step needs one`).
- A flow that reuses a read value now pushes to Browsa and replays there (no change to the service). `push()` drops the read's `save_as` (the read stays in the run's output) and writes `{{saved.<step>.<path>}}` as follows: a string or untyped field through a hidden twin read `<step>_ref` (`save_as`), so the typed text is the page text; an integer field, and a read by pattern, `pick` or `nested` (read by Browsa's model there), as `{{_extracts.<step>.<path>}}`. A number field is refused (`local_only`): the service would type 20 as 20.0. Each reference gets an `assertions` entry after its read, so an empty value fails the run (`invalid_output`, 0 credits) instead of typing an empty string. A value in an address is percent-encoded there too. Still refused (`local_only`, with the reason): a reference that is the whole address or starts one (Browsa does not check the origin of an address a page chose), a twin name that collides with a step id, `save_as` or another twin, and upload and download steps. Differences from a local replay: on Browsa a click on a name several elements share takes the first visible one; an integer is parsed by the service (`1.234,56` and some other formats may differ from Ghostwright's reading); a model read's value is the model's. Tests: `test/unit/cloud.test.ts`.

## 0.4.0 (2026-12-24)

Three things real workflows need in saved flows. Tests: `test/e2e/v04.test.ts` (SDK), `test/e2e/v04-mcp.test.ts` (over real MCP stdio), `test/unit/v04.test.ts`; local fixture pages, headless, no model for replays.

- **A value read in one step, used in a later step.** A later step's typed text, chosen option, opened address (also the path a click went to) or locator that equals, as the whole text (or, in an address, a whole path segment or query value), a value an earlier read returned is saved as `{{saved.<step>.<path>}}` instead of the literal; the read step gets `save_as`. A replay fills it from what the read returned in that run. When the read gave nothing the step that uses it fails with `FlowError` `read_missing`, naming both steps, and is not repaired. Inside longer text only the placeholder you write counts. Every automatic reference is said in the `do` reply and listed in the `save` warnings; `literal: true` on `do` (SDK and MCP) keeps the literal. A value put in an address is percent-encoded, in typed text it is plain text (never expanded as a secret or param token). The placeholder in text you write (SDK `do()` / `goto()`, MCP `do` / `open`) is `%saved.<step>.<path>%`, next to `%param%`; `extract()` returns the placeholders of its values as `refs`, the MCP `read` too. `Flow.do(action)` is new: a no-model action recorded as a step.
- **Upload in saved flows.** `do` with `action: "upload"` records a `type` step with `upload: true` and the path as a `{{param}}`; the flow never holds a path or file content. Checked when recording and on replay: the file exists, is readable, at most 50 MB, and inside the working folder (`allowUploadOutsideCwd`, `--allow-upload-outside-cwd`); the file input is read back after the upload. A skill's input schema shows the param with `format: "file-path"`. MCP: `do` with `action: "upload"` and `path: "%param%"`. Failures: `FlowError` `upload_refused`.
- **Download in saved flows.** A step whose action starts a download is saved with `download: true`. A replay waits for it to finish and saves it under `<store>/downloads/<flow>/` (`run(name, params, { downloadDir })`, `--downloads <dir>`), never over a file already there, with a safe name; `RunResult.downloads` lists `path`, `name`, `size` and `url` of each file (the MCP skill result and `ghostwright run` too). Every tab of the browser context is watched; a download that starts within 1.5 s after a click (new tab, blob link, delayed `location.href`, fetch then link click) counts as the step's. A download that fails or is not done in `downloadTimeoutMs` (default 60 s, measured from the start of the step, for a click and a navigation) is `FlowError` `download_failed`; a step that starts none is `site_changed`. For a click and for a navigation.
- Upload also works on a button that opens the file chooser (answered on record and replay; one that opens none fails). A long download name keeps its extension. Recording a navigation whose download body is slow no longer fails after 60 s as a navigation error. A param whose example is `12` no longer rewrites `127.0.0.1` in a saved address (whole path segment or query value only).
- Second gate: a download that begins after the step but before the next action or `save` is claimed by the last click or address (`download: true`, `download_after_ms`); a replay waits twice that, at least 5 s, at most 60 s. An action or address that failed while recording is in the `save` warnings (SDK and MCP). Automatic references now reach the MCP `save` warnings. A click or typed text with an identifier-like token (`INV-100`, `4521`) that is no param and no reference is flagged in the `do` reply and the `save` warnings. A reference that is the whole address opens the value as the address (resolved against the page; same origin as the read, or an allowed host, else the step fails naming the host). Limits: a page that opens two file choosers on one click gets only the first answered; a download that begins after `save` is not seen.
- Third gate: `do` takes `download: true` (SDK `Flow.do`/`gw.do`, MCP `do`): recording waits for the download to begin and finish (`downloadTimeoutMs` of `Ghostwright.create`, default 60 s), fails the action when none comes, and saves the step with `download_after_ms`. The identifier warning is only for clicked names and chosen options, says what to do, and a replay that cannot find such an element says it was recorded with that exact value. A read whose value is a full address shown as text now compiles (it was skipped unless it was a link's `href`); a link's `href` read as a path compiles too. A download the page starts itself (a timer) before the next action is attributed to the last step.
- `push()` refuses a flow with an upload or download step, or with `{{saved...}}` (Browsa's replay does not resolve that form): `FlowError` `local_only`.
- `learn` and `do` tell an agent that a page value must be `read` first, or it is saved as one literal.
- New fields are Ghostwright's, read by local replays; `schema/recipe-v1.json` is unchanged. Limits: one file per upload; a download that starts later than 1.5 s after the click is not seen; the file's content is not checked; tried with local Chrome only. See `docs/record-replay.md` and `docs/mcp.md`.
- `ghostwright mcp install` carries `--downloads` and `--allow-upload-outside-cwd` into the entry.

## 0.3.1 (2026-12-24)

- `ghostwright mcp install [--client claude-code|cursor|vscode|codex] [--scope project|user] [--print]`: writes the MCP server entry into the coding agent's config (Claude Code `.mcp.json`, Cursor `.cursor/mcp.json`, VS Code `.vscode/mcp.json`, Codex `.codex/config.toml`) so nobody pastes JSON. `--client` is repeatable. Checked in a real Claude Code session; the other three follow their documentation and were not tried in the apps. Merges with the file, refuses a JSON file that does not parse, does nothing when the entry is already there, and carries `--store`, `--secret`, `--allow-domain`, `--reply-ms` and `--headed` into the entry. With no `--client` it writes for the agents it finds, or prints the entry for each. User scope: Cursor and Codex files; Claude Code and VS Code say what to run instead. See `docs/mcp.md`.
- `npm run docs:check` compares `docs/api.md` with line endings normalised, so a CRLF checkout (Windows CI) no longer reports it out of date.

## 0.3.0 (2026-12-23)

`ghostwright mcp`: an MCP server that lets a coding agent (Claude Code, Cursor, Codex) learn a website task once and keep it as a tool. The calling agent is the model, so no model key is needed. See `docs/mcp.md`.

- Tools: `open`, `view`, `do`, `read`, `learn`, `save`, `discard`, `skills`, `result`, and one `skill_<name>` per saved flow (the list is re-sent after a save).
- `read` takes the answer the agent read, checks it against the page and compiles it to a page read when it can; the result says whether it compiled.
- A replay that fails returns the step, the reason and the page view, and leaves the browser on that page.
- A call still running after 50 s (`--reply-ms`) replies with `running: true`; `result` returns the rest.
- `--secret name=ENV_VAR@https://origin` (repeatable) and `--allow-domain <host>` (repeatable); `ghostwright run` takes `--secret` too. Every option also takes `--option=value`; an unknown option, a `--secret` whose origin is not `http(s)://host[:port]`, or extra words after `list` and `mcp` fail with a message and exit 1.
- Reads: a top-level list or a plain value compiles (wrapped inside, unwrapped in the skill's output); an empty or one-letter answer is refused (a single digit is fine), an answer whose words are not in the page's full text is refused, and a number must be on the page as a whole number. A compiled read returns the page's own text ("$981.00", "12.5%", "5 kg", "1,234").
- A compiled read on replay waits while the page is at work (a request in flight, a loading indicator), up to 30 s, then fails. A read of a part of the page that changed after the action before it when recorded also waits for that part to change since the run's action and then stay still for twice the longest recorded pause between changes (1 s to 5 s); with no change the step fails with "the page did not react". Judged by DOM changes, so a page with no loading label and no request is covered; rows that arrive further apart than the window (1 s for a recording made on a fast page) are read partly and the run still says ok; `save` warns about such a read. This is in the replay itself, so `gw.run` has it too.
- A skill with a read that did not compile returns `status: "needs_read"` (what, schema, view) instead of an error; `save` names those reads. `RunOptions.deferReads` and `RunResult.needsRead` are the library side.
- A dropdown choice can be a skill input.
- `--allow-domain`: a listed host is http and https on any port (`host:port` that port only); redirects are refused before the request is sent.
- A secret is refused for a form that posts to an origin it is not allowed on, and a post carrying it there is blocked; so is a hop of a redirect whose address carries a typed secret to such an origin. `ghostwright run --secret` stores the secret's name in the flow, not the variable's.
- A long call keeps its reply until `result` reads it; other tools answer `busy` while one runs.
- The agent is told the secret names (server instructions and the `do` description). Skill names must be a-z, 0-9 and -; `save` warns about a param no step uses; wrong input is refused naming the field.
- Purchase guard: a button whose own label names a price, soft hyphens and zero-width characters stripped before matching, buy and pay words as the whole label in German, French, Spanish, Italian, Portuguese, Chinese and Japanese, and checkout phrases ("Finalizar compra", "Passer commande", "Kauf abschliessen", "确认付款", "購入を確定"), each with look-alikes that pass ("支付方式", "Finalizar sesión"). It remains a filter on words and context, not a proof.
- `ghostwright view` of something that is not an address exits 1 with a message.
- `do()` records a step while a flow is recording (by element id) and takes `%param%` in typed text.
- `SKILL.md` ships in the package: the command line for agents without MCP.
- Canvas apps that offer an accessibility placeholder (`flt-semantics-placeholder`) and almost no other controls: the view switches it on once per document and lists the controls. Experimental: tested on an imitation page only, not yet on a live app.
- New tests, no code change needed: pages that redefine built-in functions, pages that never go quiet (a clock, a countdown, polling), and clicks on targets under headers, banners and overlays.
- The vendored flow format is in step with Browsa's again.
- Tests: the Windows-only failures of 0.2.x (CRLF in two docs checks, Unix file modes in two security tests) no longer fail there.

## 0.2.0 (2026-11-21)

What the 0.1 benchmark found, fixed, with regression tests (`test/e2e/v02*.test.ts`, `test/unit/v02.test.ts`). The benchmark itself (task set, harness, results) is now in this repository: `bench/suite/`.

Replay

- Controls that are named alike ("Compare" in every card, "Delete" in every row) are told apart by the text of their own item, saved as `target.within`. After a reorder a step finds the same item in its new place with no model; when the item is gone the step fails instead of acting on its neighbour.
- Position (an `nth-of-type` selector, the XPath) no longer decides for an element that has a name: it only breaks a tie that is left.
- A toggle records the state it took (open, checked, pressed). A replay that finds it already in that state does not click it again; one that leaves it in another state fails.
- A redesign that breaks every step can be repaired in one run: each step may be repaired once (the cap was 3 steps). `flow.save({ maxRepairs })` and `run(name, params, { maxRepairs })` set a lower one.
- A repair works the way `act()` does (whole page, folded lists, menus that open) and is told what the step did when it was recorded.
- Extracts whose values are a part of an element's text ("Kestrel Sling — $45", "Guests: 3", a line of code) compile to a selector plus a pattern (`how.match`), so their replays need no model. Lists whose rows are one text each compile the same way.

What "done" means

- A click on a control must change the page or send a request. A click that left the page exactly as it was is `ok: false` ("no effect"), where 0.1 could report an action as done when nothing had happened.
- A field is read back after typing: `ok` only when it holds the text (formatting a field adds is left aside). Typing into a field given by role and name is checked too.
- `do()` reports the element it acted on, so effects are checked for actions given by role and name as well as by id.

Actions

- Date and time fields (`date`, `time`, `datetime-local`, `month`, `week`) take what a person writes ("24 December 2026", "2:30 pm") and are set in the field's own format. 0.1 typed keys into them, which gave dates like `61224-02-20`.
- Menus that open on hover: the model can `hover` and then act in what opened; elements that a `:hover` rule opens something for are listed.
- `scroll` takes `to: "top" | "bottom" | "50%"`, for the page or inside a scrolling box (now listed as `scrollbox`).
- A link that opens a new tab is followed: the next action happens in the new tab (`followNewTabs: false` stays put). `gw.page` is the tab Ghostwright works in.
- Frames inside frames of other sites take clicks and typing; controls in closed shadow roots are found.
- A custom dropdown that opens a list of choices gets its second step (pick the option) without being told.
- `extract()` reads every row of a table and every item of a list; the view an act uses still folds long ones.
- `observe(request)` returns `selector`: one CSS selector from the top document, frames first (`iframe#pay >>> button`), and `frame`.

Safety

- The purchase guard was reworked in both directions and is tested on two tables of cases (`test/e2e/v02-guard.test.ts`, `test/e2e/held-guard.test.ts`); it is a filter on words and context, not a proof. Labels that only commit money, as whole words ("Place your order", "Pay now", "Charge my card", a submit of a form with card fields) are always refused. "Buy", "Purchase", "Pay", "Order", "Checkout", "Subscribe", "Confirm", "Book now", "Reserve", "Upgrade", "Renew", "Get it today" and free trials are refused only where money is in play: a price or total in the control's label, form or card, or anywhere on a small page, card fields, or a checkout, cart, payment, billing or pricing address. A newsletter "Subscribe", an appointment "Confirm", "Order by date" and "Donated items" go through. Fields, checkboxes and radio buttons are never refused for what their label says ("Confirm password", "Pay with card").
- A purchase form that a page script submits while an action runs (a click on a box whose handler calls `requestSubmit()`) is stopped in the page. A script that sends the order by `fetch` or `form.submit()` is not caught.
- A model behind an OpenAI-compatible endpoint that serves a listed model by its usual id (`openai/gpt-5.6-luna` through a gateway) is priced as that model. 0.1 counted it at the assumed price, about 40 times too high, which made `maxCostUsd` stop far too early.

First run

- `npx ghostwright init` writes `quickstart.mjs`; `npx ghostwright --version`.
- A missing model key is reported by `Ghostwright.create()` before any browser starts, in one sentence that names the variable (`ModelError` `model_key_missing`).
- `require("ghostwright")` works (Node 20.19+, 22.12+); on an older Node the error says what to do. Types resolve from ES module and CommonJS projects.
- Runnable examples ship in the package (`examples/*.mjs`, importing from `ghostwright`), each covered by a test.
- Docs: guides, the recipe format, and an API reference written from the types (`docs/`).

Found by the independent release gate on held-out pages, and fixed before release (tests: `test/e2e/held.test.ts`, `test/e2e/held-guard.test.ts`, `test/unit/gate.fixes.test.ts`)

- A compiled table read saves the header of each column it reads and checks it on replay. Reordered columns used to return another column's values with no error; now the step fails and is repaired.
- `act()` asks the model what is left after an action that leaves a JavaScript dialog open, is a hover the instruction did not ask for, or is the first part of a several-part instruction, so "hover ... and open the link" is no longer `ok` after the hover. A confirmation box the instruction did not ask to confirm is left for the next instruction. A scroll that moved nothing is `ok: false`.
- A repair of an instruction that took several actions (open the dropdown, pick the option) replaces all of its steps; the later ones are no longer run again on top of the repair.
- JavaScript dialogs: the model is offered the `dialog` action in `act()` and `agent()` and sees the dialog's text; the answer is recorded on the step that opened the dialog and replayed.
- Replays wait for an element or an extract's content that comes late: about one and a half times what the step took when recorded (`after_ms`), between 1.5 s and 15 s. A repair that ends on the steps the flow already had is not promoted as a new version.
- More extracts compile: a list of plain values (with repeats), and a list of objects that each hold one more list. Values in an element of their own inside a row are read from that element. A number is matched as a whole number ("2" is not found in "TR-200").
- `local()` gives Chrome 30 s to start, kills a browser that hung (with its temporary profile) and starts it once more; a second hang is `browser_start`.
- Second gate pass: the text typed into a `prompt()` is recorded (as a param when it came from one, as a secret token when it is a secret) and replayed; before, replays accepted the prompt empty. The purchase guard also refuses "Complete booking", "Send payment", "Authorize $40", "Tip $5", "Top up", "Join now" and "Reserve my place" where money is in play, a generic submit where the page says the card is charged now, and Enter in a form with no submit button that states a price; it no longer refuses "Upgrade your browser". Each new word has a look-alike that must pass ("Booking history", "Tip of the day", "Join our newsletter", "Authorize app access").
- An `extract()` that reads nothing waits up to 15 s and reads once more (`waitMs`) when the page was at work when its view was taken (a request in flight, "Running…"), is at work now, or has changed since; a list that arrives in a slow response while the model answers is no longer returned empty. An `act()` whose model says "nothing left" with a reason that the work is not finished waits and asks once more. A repair that ends on the step the flow already had keeps the step's timing and is not promoted as a new version.
- `flow.save()` warns when an instruction failed while recording (it is not in the flow). A rate-limited model call waits as long as the provider's `Retry-After` asks (at most 20 s) before its one retry.

Changed behaviour to know about

- A click that changes nothing at all on a control now fails where it passed silently in some cases; a click whose only effect arrives after the page went quiet fails too (`wait` for it).
- A step recorded by 0.1 with only a positional selector and a name that now matches several elements may need one repair.
- `target.within` and `how.match` are read by local replays. A push to Browsa leaves `within` out and turns an extract with `match` into a model extract.

## 0.1.1 (2026-11-19)

- Replay: a parameterised step ("open the %tag% tag") on a page with two links of the same name (a tag in a quote and in the sidebar, a book's cover and title) now replays with 0 model calls. The step's recorded heading context breaks the tie among exact name matches; a value that is not on the page still fails.
- README: logo, badges, a measured first-run vs replay chart (`bench/first-vs-replay.mts`, results in `bench/results/`), CONTRIBUTING.md and SECURITY.md.

## 0.1.0 (2026-11-19)

First release: `act`, `observe`, `extract` and `agent` on any page; flows recorded once and replayed with zero model calls; repair with review; secrets by reference, locked to their sites; local Chrome, any CDP endpoint, or Browsa cloud browsers.
