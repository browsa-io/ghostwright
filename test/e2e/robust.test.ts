// Robustness of the page engine: a hostile page, a page that never goes quiet,
// clicks that must land on the element meant, and canvas apps with a hidden
// accessibility placeholder. Local fixture pages, headless, no model.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Ghostwright } from "../../src/index.js";
import { lines } from "../mock-model.js";
import { startFixtures, type Fixtures } from "../server.js";
import { open, tempStore } from "./helpers.js";

let fx: Fixtures;
let gw: Ghostwright;
beforeAll(async () => { fx = await startFixtures(); gw = await open({ store: tempStore() }); });
afterAll(async () => { await gw?.close(); await fx?.close(); });

const status = () => gw.page.textContent("#status");

describe("a hostile page", () => {
  it("still lists the real controls, and acting on them works", async () => {
    await gw.goto(`${fx.url}/robust-hostile.html`);
    const v = (await gw.observe()).view;
    const l = lines(v);
    for (const [role, name] of [["button", "Save draft"], ["link", "Pricing"], ["textbox", "Email"], ["checkbox", "I agree"]]) {
      expect(l.some(x => x.role === role && x.name === name), `${role} "${name}" in\n${v}`).toBe(true);
    }
    const r = await gw.do({ action: "click", role: "button", name: "Save draft" });
    expect(r.ok, r.reason).toBe(true);
    expect(await gw.page.evaluate(() => document.getElementById("out")!.dataset.v)).toBe("SAVED");
    const t = await gw.do({ action: "type", role: "textbox", name: "Email", text: "ada@example.com" });
    expect(t.ok, t.reason).toBe(true);
    expect(await gw.page.inputValue("#email")).toBe("ada@example.com");
    const c = await gw.do({ action: "check", role: "checkbox", name: "I agree" });
    expect(c.ok, c.reason).toBe(true);
    expect(await gw.page.isChecked("#agree")).toBe(true);
  });
});

describe("a page that never goes quiet for harmless reasons", () => {
  it("waitForReady and do() settle long before their cap", async () => {
    await gw.goto(`${fx.url}/robust-quiet.html`);
    const r = await gw.waitForReady({ timeoutMs: 8000 });
    expect(r.ready).toBe(true);
    expect(r.ms).toBeLessThan(3000);
    const t0 = Date.now();
    const a = await gw.do({ action: "click", role: "button", name: "Go" });
    expect(a.ok, a.reason).toBe(true);
    expect(await status()).toBe("CLICKED");
    expect(Date.now() - t0, JSON.stringify(a.settle)).toBeLessThan(3000);
  });

  it("still waits for content that really is loading", async () => {
    await gw.goto(`${fx.url}/robust-quiet.html?late`);
    const r = await gw.waitForReady({ timeoutMs: 8000 });
    expect(r.ready).toBe(true);
    expect((await gw.observe()).view).toContain("Report ready");
  });
});

describe("a click lands on the element meant", () => {
  it.each([
    ["Sticky target", "A"],
    ["Banner target", "BANNER"],
    ["Transparent centre", "C"],
    ["Scrolled target", "D"],
  ])("%s", async (name, expected) => {
    await gw.goto(`${fx.url}/robust-click.html`);
    const r = await gw.do({ action: "click", role: "button", name });
    expect(r.ok, r.reason).toBe(true);
    expect(await status()).toBe(expected);
  });

  it("a fully covered target fails with a reason and clicks nothing", async () => {
    await gw.goto(`${fx.url}/robust-click.html`);
    const r = await gw.do({ action: "click", role: "button", name: "Fully covered" });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/covered|blocked/i);
    expect(await status()).toBe("none");
  });
});

describe("a canvas app with a hidden accessibility placeholder", () => {
  it("activates it once and lists the controls", async () => {
    await gw.goto(`${fx.url}/robust-flutter.html`);
    const v = (await gw.observe()).view;
    const l = lines(v);
    for (const n of ["Add item", "Open settings", "Sign out"]) expect(l.some(x => x.role === "button" && x.name === n), v).toBe(true);
    await gw.observe();
    expect(await gw.page.textContent("#log")).toBe("1");
    const r = await gw.do({ action: "click", role: "button", name: "Open settings" });
    expect(r.ok, r.reason).toBe(true);
    expect(await gw.page.textContent("#log")).toBe("PICKED Open settings");
  });
});
