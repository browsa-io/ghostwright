---
name: ghostwright
description: Look at web pages and run saved browser flows from the command line with Ghostwright. Use when a task needs a page read as text, or a flow that was saved earlier replayed.
---

# Ghostwright from the command line

Ghostwright replays saved browser flows without a model. These commands need no model key.

## See a page

```
npx ghostwright view https://example.com
```

Prints the page as text with `[id]` numbers for its elements. Add `--headed` to watch the browser.

## List saved flows

```
npx ghostwright list
```

One line per flow: name, version, steps. Flows live in `.ghostwright`; `--store <dir>` picks another folder.

## Run a saved flow

```
npx ghostwright run <flow> key=value
```

A flow that downloads saves its files in `.ghostwright/downloads/<flow>/` (`--downloads <dir>` picks another folder) and the last stderr lines name each file. A flow that uploads takes the file path as a param (`doc=./receipt.pdf`); only files inside the working folder are accepted unless you add `--allow-upload-outside-cwd`.

A flow that types a secret needs it by reference: add `--secret name=ENV_VAR@https://origin` (the environment variable's name, never the value).

Pass each param of the flow as `key=value`. The output is JSON on stdout. The last line on stderr says the steps, the model calls (0 when nothing needed one) and the time. If a step fails, the run stops and says which step and why. Nothing is repaired without a model.

## Go back to an earlier version

```
npx ghostwright rollback <flow> 1
```

## Read data off a page

```
npx ghostwright extract https://example.com "the page title" --schema answer.json
```

This one needs a model: set `GHOSTWRIGHT_MODEL` (for example `openai/gpt-5.6-luna`) and its key.

## Record new flows

Recording is done through the MCP server, where you are the model:

```
npx -y ghostwright mcp --store .ghostwright
```

Add it to your agent with `npx -y ghostwright mcp install` (Claude Code, Cursor, VS Code, Codex; `--print` shows the file first), or as a stdio server (Claude Code: `claude mcp add --scope project ghostwright -- npx -y ghostwright mcp`). Then `learn`, `open`, `do`, `read`, `save`; the saved flow is a tool named `skill_<name>`. See docs/mcp.md in the package. `save` over MCP refuses a flow with inputs that clicks a name holding an identifier (INV-100) taken from the page without a `read`; it says what to do, or `accept_literals: true`. `do` also takes `action: "upload"` with `path: "%param%"`, and `read` lists `%saved.<step>.<field>%` placeholders for later steps; options `--downloads <dir>` and `--allow-upload-outside-cwd`.

## Rules

- Never type a password into a command. Pass secrets to the server with `--secret name=ENV_VAR@https://origin`.
- A purchase is refused unless the person allows it.
