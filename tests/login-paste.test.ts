import { describe, it, expect, vi, afterEach } from "vitest";
import { codeFromPastedUrl } from "../src/utils/auth.js";
import { isSprintChallenge } from "../src/utils/entitlement.js";

describe("codeFromPastedUrl", () => {
  const state = "abc123";

  it("reads the code from the full callback address", () => {
    expect(codeFromPastedUrl(`http://127.0.0.1:53211/callback?code=xyz&state=${state}`, state)).toBe("xyz");
  });

  it("accepts the address without the scheme and with spaces around it", () => {
    expect(codeFromPastedUrl(`  127.0.0.1:53211/callback?code=xyz&state=${state}  `, state)).toBe("xyz");
  });

  it("refuses a wrong state", () => {
    expect(codeFromPastedUrl("http://127.0.0.1:1/callback?code=xyz&state=other", state)).toBeNull();
  });

  it("refuses a missing code and empty input", () => {
    expect(codeFromPastedUrl(`http://127.0.0.1:1/callback?state=${state}`, state)).toBeNull();
    expect(codeFromPastedUrl("", state)).toBeNull();
    expect(codeFromPastedUrl("not a url ::", state)).toBeNull();
  });
});

describe("isSprintChallenge", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const sprint = (body: unknown, ok = true) =>
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify(body), { status: ok ? 200 : 404, headers: { "Content-Type": "application/json" } }),
    );

  it("matches this week's sprint by slug or id", async () => {
    sprint({ challenge: { id: "c9", slug: "url-shortener" } });
    expect(await isSprintChallenge("https://api.example", "url-shortener")).toBe(true);
    expect(await isSprintChallenge("https://api.example", "c9")).toBe(true);
  });

  it("is false for another challenge and when the endpoint is missing", async () => {
    sprint({ challenge: { id: "c9", slug: "url-shortener" } });
    expect(await isSprintChallenge("https://api.example", "bookshelf-rest-api")).toBe(false);
    sprint({ detail: "Not Found" }, false);
    expect(await isSprintChallenge("https://api.example", "url-shortener")).toBe(false);
  });
});
