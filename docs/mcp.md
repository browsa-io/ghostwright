# MCP: learn a task once, keep it as a tool

`ghostwright mcp` is an MCP server (stdio). The coding agent that calls it is the model, so **no model key is needed**. The agent does a web task once through small tools; Ghostwright records it as a flow; from then on the flow is one typed tool, `skill_<name>`, that replays in a real browser with 0 model calls.

What each step still gets: the effect check ("done" means the page changed as the action should), secrets by reference, the purchase guard, and reads compiled to page reads.

## Setup

One command writes the entry for the coding agents it finds (their config folder or file is in this folder or your home folder), merging with what is there:

```
npx -y ghostwright mcp install [--client claude-code|cursor|vscode|codex] [--scope project|user] [--print]
```

`--client` can be given more than once. The file written for Claude Code was loaded by a real Claude Code session before release; the Cursor, VS Code and Codex files follow those clients' documentation and were not tried in the apps themselves.

| Client | Project file (default) | User file (`--scope user`) | Shape |
|---|---|---|---|
| Claude Code | `.mcp.json` | none: run `claude mcp add --scope user ghostwright -- npx -y ghostwright mcp` | `mcpServers` |
| Cursor | `.cursor/mcp.json` | `~/.cursor/mcp.json` | `mcpServers`, `"type": "stdio"` |
| VS Code | `.vscode/mcp.json` | none: run "MCP: Open User Configuration" and add the entry | `servers`, `"type": "stdio"` |
| Codex | `.codex/config.toml` (Codex reads it in trusted projects) | `~/.codex/config.toml` | `[mcp_servers.ghostwright]` table |

Other servers and keys in the file are kept (a JSON file is rewritten with its own indentation). A JSON file that does not parse is refused and not changed. Installing twice changes nothing; a changed JSON entry is updated. A Codex file that already has a different `[mcp_servers.ghostwright]` table is left for you to edit (TOML is appended to, not parsed). `--print` shows the file it would write and writes nothing. With no agent found it prints the entry for each client. `--store`, `--secret`, `--allow-domain`, `--reply-ms` and `--headed` given after `install` go into the entry; a secret is only its variable's name, never its value.

By hand, Claude Code (for this project; `--scope user` for every project):

```
claude mcp add --scope project ghostwright -- npx -y ghostwright mcp --store .ghostwright
```

Cursor (`.cursor/mcp.json`):

```json
{ "mcpServers": { "ghostwright": { "type": "stdio", "command": "npx", "args": ["-y", "ghostwright", "mcp", "--store", ".ghostwright"] } } }
```

Any other MCP client: run `npx -y ghostwright mcp` as a stdio server (`-y` installs it without asking).

Options:

| Option | |
|---|---|
| `--store <dir>` | where flows are saved (default `.ghostwright`) |
| `--headed` | show the browser (default: headless) |
| `--secret name=ENV_VAR@https://origin` | repeatable. The value is read from that environment variable, typed only on that origin, and never shown |
| `--allow-domain <host>` | repeatable. Pages may go only to these hosts and their subdomains: a bare `example.com` allows http and https on any port; `example.com:8080` allows that port only (either scheme). Page and frame navigations are refused before any request leaves, redirects included; a refused link goes back. Requests a page's own scripts make (fetch, XHR, images, beacons, WebSockets, service workers) are NOT filtered. Not given: no limit |
| `--reply-ms <n>` | answer a call still running after n ms (default 50000; a whole number, 100 or more) |

Chrome must be installed (Ghostwright drives your local Chrome). Without `GHOSTWRIGHT_MODEL` no model is ever called; with it (and its key) a broken step is repaired by that model, as in the library.

## Tools

| Tool | |
|---|---|
| `open(url)` | Open a page; returns the page view. |
| `view()` | The page as text with `[id]` per element. |
| `do(action, id, ...)` | One action: click, type, select, press, check, uncheck, hover, scroll, back, wait. Effect-checked; purchases refused (a tool error). Typed text may hold `%param%` or a secret by its name (`%pw%`; the names are in the server instructions and this tool's description). |
| `read(what, schema, answer)` | You read the answer from the view and pass it with a JSON Schema. It is checked against the page and compiled to a page read when it can. The result says `compiled: true` (replays need no model) or `false` (a replay returns `needs_read` with the page view for you to read). Shapes that compile: an object of strings and numbers, an object holding a list of such objects, a top-level list, or one plain value (the skill returns the list or value itself). The view may shorten long text; an answer is checked against the page's full text. An answer that is not on the page, an empty string or a one-letter string is refused (a single digit is fine), and a number must be on the page as a whole number. A compiled read returns the page's own text ("$981.00", "12.5%", "5 kg", "1,234"). |
| `learn(name, description, params)` | Start recording. `params` are example values; where one appears in what you type or open, it becomes an input of the skill. |
| `save()` | Save the flow. Returns warnings (an action that was not recorded, a read that will need you on every run, a param no step uses). The skill name must be a-z, 0-9 and - (anything else is refused, not changed). A tool `skill_<name>` appears and the client is told the tool list changed. |
| `discard()` | Stop recording. |
| `skills()` | The saved skills. |
| `skill_<name>(params)` | Replay. Returns `output`, `steps`, `modelCalls` and `ms`. An input of the wrong type is refused with a message naming it. A dropdown choice and a typed value can both be inputs. If a read in the skill did not compile, the call is not an error: the steps ran and the result is `status: "needs_read"` with `needs_read` (what to read, its schema, the page view); you read it and answer your user. |
| `result()` | The reply of a call that answered `running: true` after the reply limit: waits for it again, or returns it if it finished (it is kept until read; the reply names the call it belongs to in `tool`). While a call runs, every other tool answers `busy` at once. |

When a replayed step fails, the call is an error that carries `step`, `reason` and the current page `view`. The browser stays on that page: finish the job with `do` and `read`, then `learn` and record again (saving again makes a new version).

## Worked example

```
learn   { name: "find-mug", description: "Search the mug shop, return the first hit", params: { query: "red" } }
open    { url: "http://localhost:3000/shop" }
do      { action: "type", id: 3, text: "%query%" }
do      { action: "click", id: 4 }
read    { what: "the first hit", schema: { type: "object", properties: { name: {type:"string"}, price: {type:"string"} }, required: ["name","price"] },
          answer: { name: "Red mug", price: "$12.50" } }      -> compiled: true
save    {}                                                   -> skill_find-mug
skill_find-mug { query: "green" }   -> output { name: "Green bowl", price: "$18.25" }, modelCalls: 0
```

This run is the test `test/e2e/mcp.test.ts`, over real stdio against a local page. The same test renames the page's Search button and checks that the call then fails with the step, the reason and the view instead of reporting success.

## Safety

- A secret's literal value is masked in tool results, views and traces, and is not in the saved flow (it holds `{{secret:name}}`). A page that receives the value can show it re-encoded (reversed, in base64, in parts), which masking does not catch. Typing is refused on an origin the secret is not allowed for, and into a form that posts to such an origin; a form post carrying the value to such an origin, and an address carrying it (each hop of a redirect too), are blocked. Not covered: a page script that sends the value itself.
- The purchase guard is on, with no switch in this mode. It is a filter on words and context, not a proof: it refuses buy and pay words (several languages, invisible characters stripped), a button whose own label names a price, and forms with card fields.
- `--allow-domain` limits where the browser may go (see Options).

## Limits

- One browser and one recording at a time; calls run one after another.
- `do` takes an element `[id]` from the latest view. A `do` that ends up without a recorded step (no locator) is listed in the `save` warnings.
- A `read` that does not compile replays by returning the view, not the data: the host agent reads it again.
- Without a model, a changed page ends the skill call with the failure above; nothing repairs it behind your back.
- Skill input is strings, numbers and booleans.
- Local Chrome only in this mode.
- A frame inside a frame of another site is not covered by the request check of `--allow-domain` after its first load.
- `--allow-domain` filters page and frame navigations. Requests a page's own scripts make (fetch, XHR, images, beacons, WebSockets, service workers) are not filtered.
- A list behind infinite scroll is read only as far as the recording scrolled: a replay scrolls as recorded and reads what that loaded. `save` warns when a recording has a scroll step before a list read.
- A read inside a frame does not compile: the skill returns `needs_read` for it on every run.
- A compiled read of a part of the page that changed after the action before it (a result that replaces the old one after a delay, rows that fill in, a next page) waits on replay: first for that part to change since the run's action (up to 5 s, or four times the wait recorded for the first change, at most 30 s; then the step fails with "the page did not react to the step before"), then for it to stay still for twice the longest pause between the recorded changes (at least 1 s, at most 5 s), and in all for at most 30 s. The wait is judged by changes to the page's DOM (nodes added, removed or their text), not by a loading label or a request, so a page with neither is covered. Rows that arrive further apart than that window are read partly, and the run still says ok: a recording made on a fast page has a window of 1 s, so a page whose rows then come more than about a second apart gives a short list. `save` warns when a read's part of the page filled in over time.
