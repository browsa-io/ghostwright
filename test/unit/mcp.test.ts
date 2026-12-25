import { describe, expect, it } from "vitest";
import { paramsSchema } from "../../src/recipe.js";
import { templatizeTokens } from "../../src/recipe.js";
import { checkInput, notSaved, skillInputSchema } from "../../src/mcp.js";
import { Secrets, allowDomainPatterns, originAllowed, parseSecret } from "../../src/secrets.js";

describe("mcp: params -> tool input schema", () => {
  it("keeps names, types and required; string, number and boolean only; no extra keys", () => {
    expect(skillInputSchema({ params: paramsSchema({ query: "laptop", limit: 5, exact: true }) })).toEqual({
      type: "object",
      properties: { query: { type: "string" }, limit: { type: "number" }, exact: { type: "boolean" } },
      required: ["query", "limit", "exact"],
      additionalProperties: false,
    });
  });
  it("a flow with no params takes an empty object", () => {
    expect(skillInputSchema({ params: paramsSchema({}) })).toEqual({ type: "object", properties: {}, required: [], additionalProperties: false });
  });
  it("a hand-edited or missing params schema degrades to strings, never throws", () => {
    expect(skillInputSchema({ params: { type: "object", properties: { a: { type: "array" } as any }, required: ["a"] } as any }).properties).toEqual({ a: { type: "string" } });
    expect(skillInputSchema({} as any)).toMatchObject({ type: "object", properties: {}, required: [] });
  });
});

describe("mcp: --secret name=ENV_VAR@origin", () => {
  it("reads the variable named, locked to the origin(s)", () => {
    const [name, ref] = parseSecret("login=MY_PW@https://a.example.com,https://b.example.com");
    expect(name).toBe("login");
    expect(ref.origins).toEqual(["https://a.example.com", "https://b.example.com"]);
    expect(ref.source).toBe("env:MY_PW");
  });
  it("refuses a spec without an origin, and does not echo a value", () => {
    for (const bad of ["login=MY_PW", "=X@https://a.test", "login=@https://a.test", "login=X@", "bad name=X@https://a.test"]) expect(() => parseSecret(bad), bad).toThrow(/name=ENV_VAR@https/);
  });
});

describe("mcp: startup options fail with a message", () => {
  it("--secret with no value, or a value instead of a variable name", () => {
    expect(() => parseSecret(undefined)).toThrow(/--secret needs a value/);
    expect(() => parseSecret("pw")).toThrow(/expected name=ENV_VAR@/);
    expect(() => parseSecret("pw=hunter2 value@https://a.test")).toThrow(/expected name=ENV_VAR@/);
  });
  it("--allow-domain takes a host or host:port, nothing else", () => {
    for (const bad of ["https://a.test", "a.test/path", "", "a b", "a.test:99999", "a.test:0"]) expect(() => allowDomainPatterns([bad]), bad).toThrow(/--allow-domain/);
  });
});

describe("mcp: --allow-domain means http and https on any port; host:port only that port", () => {
  const ok = (p: string[], url: string) => originAllowed(allowDomainPatterns(p), url);
  it("a listed host: both schemes, any port, its subdomains", () => {
    for (const u of ["http://example.com/", "https://example.com/", "http://example.com:8080/x", "https://example.com:8443/", "https://www.example.com/", "http://a.b.example.com:3000/"]) expect(ok(["example.com"], u), u).toBe(true);
    expect(ok(["localhost"], "http://localhost:4801/x")).toBe(true);
  });
  it("host:port: that port only, either scheme", () => {
    expect(ok(["example.com:8080"], "http://example.com:8080/")).toBe(true);
    expect(ok(["example.com:8080"], "https://example.com:8080/")).toBe(true);
    expect(ok(["example.com:8080"], "https://example.com/")).toBe(false);
    expect(ok(["example.com:8080"], "http://example.com:9090/")).toBe(false);
  });
  it("look-alikes are refused: another host, a suffix, userinfo, other schemes", () => {
    for (const u of ["http://evilexample.com/", "http://example.com.evil.test/", "http://example.com@evil.test/", "http://evil.test/#example.com", "ftp://example.com/", "file:///etc/hosts"]) expect(ok(["example.com"], u), u).toBe(false);
  });
  it("the library's own origin rule is unchanged: a bare host is https on the default port", () => {
    expect(originAllowed(["example.com"], "http://example.com/")).toBe(false);
    expect(originAllowed(["example.com"], "https://example.com:8443/")).toBe(false);
    expect(originAllowed(["example.com:*"], "https://example.com/")).toBe(false);
  });
});

describe("mcp: wrong input gets a message naming the field", () => {
  const schema = { type: "object", properties: { plan: { type: "string" }, n: { type: "number" }, ok: { type: "boolean" }, id: { type: "integer" } }, required: ["plan"], additionalProperties: false };
  it("a missing field, a wrong type, an unknown field, a non-object", () => {
    expect(() => checkInput("skill_x", schema, {})).toThrow(/"plan" is required/);
    expect(() => checkInput("skill_x", schema, { plan: true })).toThrow(/"plan" must be a string \(got boolean\)/);
    expect(() => checkInput("skill_x", schema, { plan: "a", n: "5" })).toThrow(/"n" must be a number \(got string\)/);
    expect(() => checkInput("skill_x", schema, { plan: "a", id: 1.5 })).toThrow(/"id" must be a whole number/);
    expect(() => checkInput("skill_x", schema, { plan: "a", other: 1 })).toThrow(/"other" is not an input/);
    expect(() => checkInput("skill_x", schema, "plan")).toThrow(/must be an object/);
    expect(() => checkInput("skill_x", schema, { plan: "a", n: 2, ok: false, id: 3 })).not.toThrow();
  });
});

describe("run --secret: the flow stores the secret's name", () => {
  it("the recipe token is {{secret:NAME}} for the name given, not for the variable", () => {
    expect(new Secrets({ login: parseSecret("login=MY_ENV_VAR@https://a.test")[1] }).tokenOf("login")).toBe("{{secret:LOGIN}}");
  });
});

describe("mcp: save refuses a flow with inputs that hardwires a page value", () => {
  it("the not-saved text lists each step and gives both ways out", () => {
    const t = notSaved([{ step: "s3", tokens: ["INV-100"] }, { step: "s5", tokens: ["4521", "B-7"] }]);
    expect(t).toMatch(/^NOT SAVED \(nothing was saved; the recording is still open\)/);
    expect(t).toMatch(/step s3 \(the exact value "INV-100"\); step s5 \(the exact value "4521", "B-7"\)/);
    expect(t).toMatch(/discard, then learn again.*read\(\).*click or choose the element.*accept_literals: true/);
  });
});

describe("a read value inside an element name", () => {
  const reads = { "saved.s3.invoice": "INV-4821", "saved.s3.n": "45", "saved.s3.who": "Ada", "saved.s3.sku": "A12" };
  it("becomes a reference only as a whole identifier-like token", () => {
    const used: string[] = [];
    expect(templatizeTokens("Download INV-4821 now", reads, used)).toBe("Download {{saved.s3.invoice}} now");
    expect(used).toEqual(["saved.s3.invoice"]);
    expect(templatizeTokens("Download INV-48215", reads)).toBe("Download INV-48215");   // not a whole token
    expect(templatizeTokens("Open Ada, 45 items", reads)).toBe("Open Ada, 45 items");   // digit-free / short
    expect(templatizeTokens("Part A12", reads)).toBe("Part {{saved.s3.sku}}");
  });
});
