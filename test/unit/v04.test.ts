// 0.4 pieces that need no browser: read references, upload paths, the skill's file input.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { toStep } from "../../src/ghostwright.js";
import { skillInputSchema } from "../../src/mcp.js";
import { paramsSchema, pathMatches, readLeaves, render, templatizeReads, templatizeUrl } from "../../src/recipe.js";
import { checkUploadPath, MAX_UPLOAD_BYTES, renderUrl, wholeLink } from "../../src/replay.js";
import { placeholders } from "../../src/secrets.js";

describe("values read earlier", () => {
  const reads = { "saved.s2.order": "A-1042", "saved.s2.total": "45" };
  it("a value becomes a reference only when it is the whole text", () => {
    expect(templatizeReads("A-1042", reads)).toBe("{{saved.s2.order}}");
    for (const t of ["find A-1042, please", "/orders/A-1042/items", "?q=A-1042&x=1", "A-10421", "XA-1042", "total 45", "145", "45.50", "x45y"]) expect(templatizeReads(t, reads)).toBe(t);
    expect(templatizeReads("a", { "saved.s2.x": "a" })).toBe("a"); // one character is never a reference
    const used: string[] = [];
    templatizeReads("A-1042", reads, used);
    expect(used).toEqual(["saved.s2.order"]);
  });
  it("in an address only a whole path segment or query value is replaced, never the host", () => {
    expect(templatizeUrl("https://x.test/orders/A-1042/items", reads)).toBe("https://x.test/orders/{{saved.s2.order}}/items");
    expect(templatizeUrl("https://x.test/s?q=A-1042&x=1", reads)).toBe("https://x.test/s?q={{saved.s2.order}}&x=1");
    expect(templatizeUrl("https://x.test/orders/A-10421?q=XA-1042", reads)).toBe("https://x.test/orders/A-10421?q=XA-1042");
    // item 12: a param "12" must not rewrite 127.0.0.1 or part of a number
    expect(templatizeUrl("http://127.0.0.1:8080/p/12?n=127", { q: "12" })).toBe("http://127.0.0.1:8080/p/{{q}}?n=127");
    expect(templatizeUrl("http://12/x", { q: "12" })).toBe("http://12/x");
  });
  it("a read's scalar leaves, by path", () => {
    expect(readLeaves("s3", { order: "A-1", rows: [{ no: "B-2", n: 7, ok: true, gone: "" }], "odd key": "x", nested: { deep: "d" } })).toEqual({
      "saved.s3.order": "A-1", "saved.s3.rows.0.no": "B-2", "saved.s3.rows.0.n": "7", "saved.s3.nested.deep": "d",
    });
    expect(readLeaves("s3", null)).toEqual({});
  });
  it("render and placeholders know the dotted form", () => {
    expect(render("type {{saved.s2.order}} and {{q}}", { "saved.s2.order": "A-1", q: "x" })).toBe("type A-1 and x");
    expect(render("{{saved.s2.order}}", {})).toBe("{{saved.s2.order}}");
    expect(placeholders("a %saved.s2.order% b %q% 50% off")).toEqual(["saved.s2.order", "q"]);
    expect(pathMatches("/orders/{{saved.s2.order}}", "/orders/A-1042", { "saved.s2.order": "A-1042" })).toBe(true);
    expect(pathMatches("/orders/{{saved.s2.order}}", "/orders/B-7", { "saved.s2.order": "A-1042" })).toBe(false);
  });
  it("toStep writes the reference into typed text, an option, an address and a path", () => {
    const e = { kind: "navigate" as const, path: "/orders/A-1042" };
    expect(toStep({ action: "type", id: 1, text: "A-1042" }, { role: "textbox", name: "Find" }, undefined, { kind: "value" }, "g", {}, "", reads)!.text).toBe("{{saved.s2.order}}");
    expect(toStep({ action: "select", id: 1, option: "45" }, { role: "combobox", name: "Tier" }, undefined, { kind: "change" }, "g", {}, "", reads)!.value).toBe("{{saved.s2.total}}");
    expect(toStep({ action: "navigate", url: "https://x.test/orders/A-1042" }, null, undefined, e, "g", {}, "", reads)).toMatchObject({ url: "https://x.test/orders/{{saved.s2.order}}", effect: { path: "/orders/{{saved.s2.order}}" } });
    // a param wins over a read with the same value
    expect(toStep({ action: "type", id: 1, text: "A-1042" }, { role: "textbox", name: "Find" }, undefined, { kind: "value" }, "g", { q: "A-1042" }, "", reads)!.text).toBe("{{q}}");
    expect(toStep({ action: "upload", id: 1, files: ["/x"] }, { role: "button", name: "File" }, "{{doc}}", { kind: "none" }, "g", { doc: "/x" }, "")).toMatchObject({ kind: "type", upload: true, text: "{{doc}}" });
  });
});

describe("upload paths", () => {
  const dir = mkdtempSync(join(process.cwd(), ".gw04u-"));
  const out = mkdtempSync(join(tmpdir(), "gw04o-"));
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); });
  it("exists, is a file, readable, small, and inside the working folder", () => {
    writeFileSync(join(dir, "a.txt"), "x");
    expect(checkUploadPath(join(dir, "a.txt"))).toMatch(/a\.txt$/);
    expect(checkUploadPath(join(".", dir.slice(process.cwd().length + 1), "a.txt"))).toMatch(/a\.txt$/);
    expect(() => checkUploadPath(join(dir, "none.txt"))).toThrow(/does not exist/);
    expect(() => checkUploadPath(dir)).toThrow(/is not a file/);
    writeFileSync(join(out, "o.txt"), "x");
    expect(() => checkUploadPath(join(out, "o.txt"))).toThrow(/outside the working folder/);
    expect(checkUploadPath(join(out, "o.txt"), true)).toMatch(/o\.txt$/);
    // a link inside the folder to a file outside it is outside
    symlinkSync(join(out, "o.txt"), join(dir, "link.txt"));
    expect(() => checkUploadPath(join(dir, "link.txt"))).toThrow(/outside the working folder/);
    expect(() => checkUploadPath(join(dir, "..", "..", "x"))).toThrow();
    writeFileSync(join(dir, "big"), "");
    truncateSync(join(dir, "big"), MAX_UPLOAD_BYTES + 1);
    expect(() => checkUploadPath(join(dir, "big"))).toThrow(/50 MB/);
    truncateSync(join(dir, "big"), MAX_UPLOAD_BYTES);
    expect(checkUploadPath(join(dir, "big"))).toMatch(/big$/);
    mkdirSync(join(dir, "sub"));
  });
  it("the skill's input schema shows the upload param as a file path", () => {
    const step = { id: "s2", kind: "type" as const, upload: true as const, text: "{{doc}}", target: { role: "button", name: "File" } };
    const schema: any = skillInputSchema({ params: paramsSchema({ doc: "x", q: "y" }), steps: [step] });
    expect(schema.properties.doc).toMatchObject({ type: "string", format: "file-path" });
    expect(schema.properties.doc.description).toMatch(/path of a file to upload/);
    expect(schema.properties.q).toEqual({ type: "string" });
  });
});

describe("a reference that is the whole address", () => {
  const read = "http://a.test:8080";
  it("the value is the address: resolved against the page, kept on its origin or an allowed one", () => {
    expect(wholeLink("/order/1", "http://a.test:8080/list", read, null)).toBe("http://a.test:8080/order/1");
    expect(wholeLink("http://a.test:8080/x?y=1", "http://a.test:8080/", read, null)).toBe("http://a.test:8080/x?y=1");
    expect(() => wholeLink("http://evil.test/x", "http://a.test:8080/", read, null)).toThrow(/evil\.test was refused/);
    expect(wholeLink("http://b.test/x", "http://a.test:8080/", read, ["http://b.test"])).toBe("http://b.test/x");
    expect(() => wholeLink("javascript:alert(1)", "http://a.test:8080/", read, ["http://a.test"])).toThrow(/not an http/);
  });
  it("one segment or query value stays percent-encoded; with no page context nothing is opened as a link", () => {
    expect(renderUrl("https://a.test/o/{{saved.s2.v}}", { "saved.s2.v": "x/y" })).toBe("https://a.test/o/x%2Fy");
    expect(renderUrl("{{saved.s2.v}}", { "saved.s2.v": "https://a.test/o" })).toBe("https%3A%2F%2Fa.test%2Fo");
  });
});
