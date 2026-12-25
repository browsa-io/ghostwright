// Browsa cloud calls against a mocked API (the Secrets API is mocked too:
// it is not deployed yet).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BrowsaCloud, parseSchedule } from "../../src/cloud.js";
import { readLeaves, render } from "../../src/recipe.js";
import { coerce } from "../../src/schema.js";
import { Store } from "../../src/store.js";
import type { Recipe } from "../../src/recipe.js";
import { env, Secrets } from "../../src/secrets.js";

function fakeApi() {
  const calls: { method: string; path: string; body: any; key: string | null }[] = [];
  const robots: { id: string; recipe_id: string; name: string }[] = [];
  const schedules: { id: string; recipe_id: string }[] = [];
  const recipes = new Set<string>();
  let n = 0;
  let runPolls = 0;
  const f = (async (url: string, init: any) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path: u.pathname + u.search, body, key: init.headers["X-API-Key"] ?? null });
    const json = (status: number, j: unknown) => new Response(JSON.stringify(j), { status, headers: { "content-type": "application/json" } });
    const m = init.method, p = u.pathname;
    if (m === "POST" && p === "/v1/recipes") { const id = "rcp-" + ++n; recipes.add(id); return json(201, { id, name: body.name, price_credits: 4, current_version: 1 }); }
    if (m === "POST" && /\/v1\/recipes\/[^/]+\/run$/.test(p)) return json(202, { id: "run-1", status: "queued" });
    if (m === "GET" && p === "/v1/recipe-runs/run-1") {
      runPolls++;
      return json(200, runPolls < 2 ? { id: "run-1", status: "running" } : { id: "run-1", status: "ok", output: { titles: ["A"] }, repaired: false, repaired_steps: [], credits: 4, duration_ms: 2100 });
    }
    if (m === "GET" && p === "/v1/robots") return json(200, { robots });
    if (m === "GET" && p === "/v1/schedules") return json(200, { schedules });
    if (m === "POST" && p === "/v1/robots") { const rb = { id: "rb-" + ++n, name: body.name, recipe_id: body.recipe_id }; robots.push(rb); return json(201, rb); }
    const rbm = /^\/v1\/robots\/([^/]+)$/.exec(p);
    if (m === "DELETE" && rbm) { const i = robots.findIndex(r => r.id === rbm[1]); if (i < 0) return json(404, { error: { code: "ROBOT_NOT_FOUND", message: "no robot" } }); robots.splice(i, 1); return new Response(null, { status: 204 }); }
    if (m === "PATCH" && rbm) {
      const rb = robots.find(r => r.id === rbm[1]);
      if (!rb) return json(404, { error: { code: "ROBOT_NOT_FOUND", message: "no robot" } });
      if (body.recipe_id) rb.recipe_id = body.recipe_id;
      return json(200, rb);
    }
    const rcm = /^\/v1\/recipes\/([^/]+)$/.exec(p);
    if (m === "DELETE" && rcm) { recipes.delete(rcm[1]); return new Response(null, { status: 204 }); }
    if (m === "GET" && rcm && recipes.has(rcm[1])) return json(200, { id: rcm[1], name: "titles", price_credits: 4 });
    return json(404, { error: { code: "NOT_FOUND", message: "nope" } });
  }) as unknown as typeof fetch;
  return { f, calls, robots, schedules, recipes };
}

function storeWith(r: Partial<Recipe> = {}): Store {
  const s = new Store(mkdtempSync(join(tmpdir(), "gw-cloud-")));
  s.promote({ name: "titles", version: 1, params: { type: "object", properties: {} }, output: { type: "object", properties: { titles: { type: "array" } } }, steps: [{ id: "s1", kind: "navigate", url: "https://books.test/" }], ...r });
  return s;
}

const opts = (api: ReturnType<typeof fakeApi>, more = {}) => ({ apiKey: "agt_test", baseUrl: "https://api.test", fetch: api.f, ...more });

describe("Browsa cloud", () => {
  it("pushes, runs and polls, and pushes again only when the flow changed", async () => {
    const api = fakeApi();
    const store = storeWith();
    const c = new BrowsaCloud(store, opts(api));
    const p = await c.push("titles");
    expect(p).toEqual({ recipeId: "rcp-1", name: "titles", version: 1, priceCredits: 4, secretNames: [] });
    expect(api.calls[0].body.recipe.name).toBe("titles");
    expect(api.calls[0].key).toBe("agt_test");
    const run = await c.run("titles", {});
    expect(run.status).toBe("ok");
    expect(run.output).toEqual({ titles: ["A"] });
    expect(run.credits).toBe(4);
    expect(api.calls.filter(x => x.method === "POST" && x.path === "/v1/recipes").length).toBe(1);
    expect(api.calls.find(x => x.path.startsWith("/v1/recipes/rcp-1/run"))?.body).toEqual({ params: {}, wait: 60 });
    // a new local version is pushed before the next run, and the old recipe (unused) is deleted
    store.promote({ ...store.load("titles")!, version: 2 });
    await c.run("titles", {});
    expect(api.calls.filter(x => x.method === "POST" && x.path === "/v1/recipes").length).toBe(2);
    expect(api.recipes.has("rcp-1")).toBe(false);
  });

  it("refuses to push a flow that uploads or downloads", async () => {
    for (const [steps, what] of [
      [[{ id: "s1", kind: "type", target: { role: "button", name: "File" }, upload: true, text: "{{doc}}" }], /uploads a file/],
      [[{ id: "s1", kind: "click", target: { role: "link", name: "Get" }, download: true }], /downloads a file/],
    ] as const) {
      const api = fakeApi();
      const c = new BrowsaCloud(storeWith({ steps: steps as never }), opts(api));
      await expect(c.push("titles")).rejects.toThrow(what);
      await expect(c.push("titles")).rejects.toThrow(/locally only/);
      expect(api.calls.length).toBe(0);
    }
  });

  it("translates a value an earlier read returned to what Browsa's replay resolves", () => {
    const read = { id: "s2", kind: "extract", from: "page", save_as: "s2", how: { css: "tr", fields: { order: "td" }, into: "rows" } };
    const r = BrowsaCloud.toBrowsa({ ...storeWith({ steps: [] }).load("titles")!, steps: [
      read,
      { id: "s3", kind: "type", target: { role: "textbox", name: "Q" }, text: "{{saved.s2.rows.0.order}}" },
      { id: "s4", kind: "navigate", url: "https://x.test/o/{{saved.s2.rows.1.order}}?a={{ saved.s2.rows.0.order }}" },
      { id: "s5", kind: "click", target: { role: "link", name: "{{saved.s2.rows.0.order}}" } },
      { id: "s5b", kind: "click", target: { role: "link", name: "Download {{saved.s2.rows.0.order}}" } },
      { id: "s6", kind: "select", target: { role: "combobox", name: "P" }, value: "{{saved.s2.rows}}" },
    ] as never });
    expect(r.steps.map(x => x.id)).toEqual(["s2", "s2_ref", "s3", "s4", "s5", "s5b", "s6"]);
    expect(r.steps[0].save_as).toBeUndefined();
    expect(r.steps[0].how?.into).toBe("rows");                        // the read stays in the output
    expect(r.steps[1]).toMatchObject({ save_as: "s2_ref", how: { css: "tr", fields: { order: "td" } } });
    expect(r.steps[1].how?.into).toBeUndefined();
    expect(r.steps[2].text).toBe("{{s2_ref.0.order}}");
    expect(r.steps[3].url).toBe("https://x.test/o/{{s2_ref.1.order}}?a={{s2_ref.0.order}}");
    expect(r.steps[4].target?.name).toBe("{{s2_ref.0.order}}");
    expect(r.steps[5].target?.name).toBe("Download {{s2_ref.0.order}}");
    expect(r.steps[6].value).toBe("{{s2_ref}}");
    expect(JSON.stringify(r.steps)).not.toContain("saved.");
    // a reference to an empty value fails the run: one assertion per distinct value, after the twin
    expect(r.assertions?.filter(x => x.after === "s2_ref").map(x => x.expr)).toEqual([
      'saved["s2_ref"][0]["order"] != null && saved["s2_ref"][0]["order"] != ""',
      'saved["s2_ref"][1]["order"] != null && saved["s2_ref"][1]["order"] != ""',
      'saved["s2_ref"] != null && saved["s2_ref"] != ""',
    ]);
  });

  it("a read by pattern, pick or nested (read by the model on Browsa) is referenced as _extracts, and a plain value read is unwrapped", () => {
    const base = storeWith({ steps: [] }).load("titles")!;
    const reads = [
      { id: "m1", kind: "extract", from: "page", save_as: "m1", how: { css: "li", fields: { name: "a" }, match: { name: "(\\w+)" }, into: "items" } },
      { id: "m2", kind: "extract", from: "page", save_as: "m2", how: { css: "li", fields: { value: "a" }, pick: "value", into: "tags" } },
      { id: "m3", kind: "extract", from: "page", save_as: "m3", how: { css: "li", fields: { n: "a" }, nested: { sub: { css: "i", fields: { q: "b" } } }, into: "rows" } },
      { id: "p1", kind: "extract", from: "page", save_as: "p1", how: { css: "b" } },
      { id: "p2", kind: "extract", from: "page", save_as: "p2", how: { css: "i", fields: { value: "u" } } },
    ];
    const r = BrowsaCloud.toBrowsa({ ...base, output: { type: "object", properties: { items: { type: "array" }, tags: { type: "array" }, rows: { type: "array" } } }, steps: [
      ...reads,
      { id: "t1", kind: "type", target: { role: "textbox", name: "Q" }, text: "{{saved.m1.items.0.name}}-{{saved.m2.tags.1}}-{{saved.m3.rows.0.sub.0.q}}-{{saved.p1.value}}-{{saved.p2.value}}" },
    ] as never });
    // model reads keep no twin and are read from _extracts; the page read p1 gets a twin
    expect(r.steps.find(x => x.id === "t1")?.text).toBe("{{_extracts.m1.0.name}}-{{_extracts.m2.1}}-{{_extracts.m3.0.sub.0.q}}-{{p1_ref}}-{{p2_ref.value}}");
    expect(r.steps.filter(x => x.id.endsWith("_ref")).map(x => x.id)).toEqual(["p1_ref", "p2_ref"]);
    for (const id of ["m1", "m2", "m3"]) expect(r.steps.find(x => x.id === id)).toMatchObject({ from: "page", how: { model: true } });
    expect(r.steps.find(x => x.id === "m1")?.save_as).toBeUndefined();
    expect(r.assertions?.map(x => x.after)).toEqual(expect.arrayContaining(["m1", "m2", "m3", "p1_ref", "p2_ref"]));
    expect(r.assertions?.find(x => x.after === "m3")?.expr).toBe('saved["_extracts"]["m3"][0]["sub"][0]["q"] != null && saved["_extracts"]["m3"][0]["sub"][0]["q"] != ""');
  });

  it("types the reference by what the output schema makes of the read: text as the page text, an integer as the service's integer, a number refused", () => {
    const base = storeWith({ steps: [] }).load("titles")!;
    const out = { type: "object", properties: { n: { type: "integer" }, p: { type: "number" }, t: { type: "string" } } };
    const read = (id: string, f: string) => ({ id, kind: "extract", from: "page", save_as: id, how: { css: "b", fields: { [f]: "i" } } });
    const use = (f: string) => BrowsaCloud.toBrowsa({ ...base, output: out, steps: [read("s1", f), { id: "s2", kind: "type", target: { role: "textbox", name: "Q" }, text: `{{saved.s1.${f}}}` }] as never });
    expect(use("t").steps.find(x => x.id === "s2")?.text).toBe("{{s1_ref.t}}");
    const n = use("n");
    expect(n.steps.find(x => x.id === "s2")?.text).toBe("{{_extracts.s1.n}}");
    expect(n.steps.some(x => x.id === "s1_ref")).toBe(false);
    expect(n.assertions?.[0]).toMatchObject({ after: "s1" });
    expect(() => use("p")).toThrow(/a number.*20\.0.*locally only/);
    // a field the schema does not name is the page text
    expect(use("z").steps.find(x => x.id === "s2")?.text).toBe("{{s1_ref.z}}");
  });

  it("refuses a push where two names would collide", () => {
    const base = storeWith({ steps: [] }).load("titles")!;
    const read = (id: string, over: object = {}) => ({ id, kind: "extract", from: "page", save_as: id, how: { css: "b", fields: { v: "i" } }, ...over });
    const type = (...refs: string[]) => ({ id: "t1", kind: "type", target: { role: "textbox", name: "Q" }, text: refs.map(r => `{{saved.${r}.v}}`).join(" ") });
    const push = (steps: unknown[]) => () => BrowsaCloud.toBrowsa({ ...base, steps: steps as never });
    expect(push([read("s1"), read("s1_ref", { save_as: "mine" }), type("s1")])).toThrow(/"s1_ref".*already a step id or save_as/);
    expect(push([read("s1"), read("x", { save_as: "s1_ref" }), type("s1")])).toThrow(/"s1_ref".*already a step id or save_as/);
    expect(push([read("A-1", { save_as: "a-1" }), read("a_1", { save_as: "a_1" }), type("a-1", "a_1")])).toThrow(/"a_1_ref".*twin of read/);
    // two long names whose last 40 characters (the twin keeps the end) are the same
    const lid = (c: string) => c.repeat(5) + "k".repeat(40);
    expect(push([read("x1", { save_as: lid("x") }), read("y1", { save_as: lid("y") }), type(lid("x"), lid("y"))])).toThrow(/twin of read/);
  });

  it("a local replay types the read's output value; for an integer field Browsa's service types the same text (test_saved_reads.py has the same table)", () => {
    const table: [string, string][] = [["In stock (20 available)", "20"], ["12", "12"], ["45.50", "45.5"], ["007", "7"], ["100000000000000001", "100000000000000000"], ["1,234", "1234"]];
    for (const [text, typed] of table) {
      const leaves = readLeaves("s2", coerce({ type: "object", properties: { n: { type: "integer" } } }, { n: text }));
      expect(render("{{saved.s2.n}}", leaves)).toBe(typed);
    }
    // a string field is the page text; a number field is the number ("£53.74" is typed 53.74)
    expect(render("{{saved.s2.t}}", readLeaves("s2", coerce({ type: "object", properties: { t: { type: "string" } } }, { t: "In stock (20 available)" })))).toBe("In stock (20 available)");
    expect(render("{{saved.s2.p}}", readLeaves("s2", coerce({ type: "object", properties: { p: { type: "number" } } }, { p: "\u00a353.74" })))).toBe("53.74");
  });

  it("keeps a save_as nothing references", () => {
    const base = storeWith({ steps: [] }).load("titles")!;
    const r = BrowsaCloud.toBrowsa({ ...base, steps: [
      { id: "s1", kind: "extract", from: "page", save_as: "s1", how: { css: "b" } },
      { id: "s2", kind: "extract", from: "page", save_as: "keep", how: { css: "i" } },
      { id: "s3", kind: "type", target: { role: "textbox", name: "Q" }, text: "{{saved.s1.value}}" },
    ] as never });
    expect(r.steps[0].save_as).toBeUndefined();
    expect(r.steps.find(x => x.id === "s2")?.save_as).toBe("keep");
    expect(r.steps.find(x => x.id === "s3")?.text).toBe("{{s1_ref}}");
  });

  it("refuses a reference that starts an address, or that no read provides", () => {
    const base = storeWith({ steps: [] }).load("titles")!;
    const read = { id: "s1", kind: "extract", from: "page", save_as: "s1", how: { css: "a", fields: { link: "a" }, into: "r" } };
    for (const url of ["{{saved.s1.r.link}}", " {{ saved.s1.r.link }}/x"]) {
      expect(() => BrowsaCloud.toBrowsa({ ...base, steps: [read, { id: "s2", kind: "navigate", url }] as never })).toThrow(/origin check/);
    }
    expect(() => BrowsaCloud.toBrowsa({ ...base, steps: [read, { id: "s2", kind: "type", text: "{{saved.s9.r.link}}" }] as never })).toThrow(/no read step/);
    expect(() => BrowsaCloud.toBrowsa({ ...base, steps: [read, { id: "s2", kind: "type", text: "{{saved.s1.other.link}}" }] as never })).toThrow(/not under the read's "r"/);
  });

  it("sends secret tokens and names, never values", async () => {
    const api = fakeApi();
    process.env.GW_CLOUD_TEST_PW = "very-secret-pw-123";
    const secrets = new Secrets({ pw: env("GW_CLOUD_TEST_PW", { origins: ["books.test"] }) });
    const store = storeWith({ steps: [
      { id: "s1", kind: "navigate", url: "https://books.test/login" },
      { id: "s2", kind: "type", target: { role: "textbox", name: "Password" }, text: "{{secret:SHOP_LOGIN:password}}" },
      { id: "s3", kind: "type", target: { role: "textbox", name: "Code" }, text: "{{totp:SHOP_TOTP}}" },
    ] });
    const c = new BrowsaCloud(store, opts(api, { secrets }));
    const p = await c.push("titles");
    expect(p.secretNames).toEqual(["SHOP_LOGIN", "SHOP_TOTP"]);
    await c.run("titles", {});
    const run = api.calls.find(x => x.path.endsWith("/run"))!;
    expect(run.body.secret_ids).toEqual(["SHOP_LOGIN", "SHOP_TOTP"]);
    const wire = JSON.stringify(api.calls.map(x => x.body));
    expect(wire.includes("very-secret-pw-123")).toBe(false);
    expect(wire).toContain("{{secret:SHOP_LOGIN:password}}");
  });

  it("updates the flow's robot in place and keeps an old recipe a schedule still uses", async () => {
    const api = fakeApi();
    const store = storeWith();
    const c = new BrowsaCloud(store, opts(api));
    const rb = await c.robot("titles", { rows: [{}], schedule: "6h", alerts: [{ field: "titles", op: "changed" }] });
    const create = api.calls.find(x => x.method === "POST" && x.path === "/v1/robots")!;
    expect(create.body).toMatchObject({ name: "titles", recipe_id: "rcp-1", inputs: [{}], schedule: { interval_seconds: 21600 }, monitors: [{ field: "titles", op: "changed" }] });
    await c.robot("titles", { schedule: null });
    const patch = api.calls.find(x => x.method === "PATCH")!;
    expect(patch.path).toBe(`/v1/robots/${rb.id}`);
    expect(patch.body).toEqual({ recipe_id: "rcp-1", schedule: null });
    // a schedule of its own still runs rcp-1: a new push keeps it, and moves the robot
    api.schedules.push({ id: "sch-1", recipe_id: "rcp-1" });
    store.promote({ ...store.load("titles")!, version: 2 });
    const p2 = await c.push("titles");
    expect(p2.replaced).toEqual({ recipeId: "rcp-1", deleted: false, keptFor: "schedule sch-1" });
    expect(api.robots[0].recipe_id).toBe(p2.recipeId);
    expect(api.recipes.has("rcp-1")).toBe(true);
    // once nothing uses it, the next push deletes the recipe it replaces
    api.schedules.length = 0;
    store.promote({ ...store.load("titles")!, version: 3 });
    const p3 = await c.push("titles");
    expect(p3.replaced).toEqual({ recipeId: p2.recipeId, deleted: true });
    expect(api.robots.length).toBe(1);
  });

  it("makes a new robot when the old one was deleted on Browsa", async () => {
    const api = fakeApi();
    const c = new BrowsaCloud(storeWith(), opts(api));
    await c.robot("titles", {});
    api.robots.length = 0;
    const rb = await c.robot("titles", { rows: [{}] });
    expect(api.robots.map(r => r.id)).toEqual([rb.id]);
  });

  it("reports API errors with their code", async () => {
    const api = fakeApi();
    const c = new BrowsaCloud(storeWith(), opts(api));
    await c.push("titles");
    const err: any = await (c as any).http("GET", "/v1/nothing").catch((e: unknown) => e);
    expect(err.code).toBe("not_found");
  });

  it("parses schedules", () => {
    expect(parseSchedule("15m")).toEqual({ interval_seconds: 900 });
    expect(parseSchedule("1d")).toEqual({ interval_seconds: 86400 });
    expect(parseSchedule(3600)).toEqual({ interval_seconds: 3600 });
    expect(() => parseSchedule("soon")).toThrow();
  });

  it("an unchanged push uploads nothing and keeps the same recipe", async () => {
    const api = fakeApi();
    const store = storeWith();
    const c = new BrowsaCloud(store, opts(api));
    const p1 = await c.push("titles");
    const p2 = await c.push("titles");
    expect(p2).toMatchObject({ recipeId: p1.recipeId, unchanged: true, priceCredits: 4 });
    expect(api.calls.filter(x => x.method === "POST" && x.path === "/v1/recipes").length).toBe(1);
    // changed content: a new recipe
    store.promote({ ...store.load("titles")!, version: 2, steps: [{ id: "s1", kind: "navigate", url: "https://books.test/new" }] });
    const p3 = await c.push("titles");
    expect(p3.recipeId).not.toBe(p1.recipeId);
    expect(p3.unchanged).toBeUndefined();
    // deleted on Browsa meanwhile: uploaded again
    api.recipes.clear();
    expect((await c.push("titles")).unchanged).toBeUndefined();
  });

  it("unpush deletes the robot and the recipe on Browsa, keeps the local flow", async () => {
    const api = fakeApi();
    const store = storeWith();
    const c = new BrowsaCloud(store, opts(api));
    const p = await c.push("titles");
    const rb = await c.robot("titles", { rows: [{}] });
    expect(await c.unpush("titles")).toEqual({ robotId: rb.id, recipeId: p.recipeId });
    expect(api.robots).toEqual([]);
    expect(api.recipes.has(p.recipeId)).toBe(false);
    expect(c.linked("titles")).toBeUndefined();
    expect(store.load("titles")).toBeTruthy();
    expect(await c.unpush("titles")).toEqual({});
  });
});
