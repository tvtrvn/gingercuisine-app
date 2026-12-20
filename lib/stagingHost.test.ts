import { describe, expect, it } from "vitest";
import { assertStagingUrl } from "./stagingHost";

describe("assertStagingUrl", () => {
  it("refuses a missing or unparseable value", () => {
    expect(() => assertStagingUrl(undefined)).toThrow(/not set/);
    expect(() => assertStagingUrl("")).toThrow(/not set/);
    expect(() => assertStagingUrl("gingercuisine-staging.vercel.app")).toThrow(/valid URL/);
  });

  it("accepts Vercel preview addresses", () => {
    const alias = "https://gingercuisine-staging.vercel.app";
    expect(assertStagingUrl(alias)).toBe(alias);
    expect(() =>
      assertStagingUrl("https://gingercuisine-app-git-staging-thinhs-projects.vercel.app/menu"),
    ).not.toThrow();
  });

  it("refuses every production address, however it is written", () => {
    const production = [
      "https://www.gingercuisine.ca",
      "https://gingercuisine.ca/menu",
      "https://WWW.GINGERCUISINE.CA",
      "https://www.gingercuisine.ca.",
      "https://www.gingercuisine.ca..",
      "https://gingercuisine.vercel.app",
      "https://gingercuisine-app.vercel.app",
      "https://GINGERCUISINE-APP.VERCEL.APP..",
      "https://user@www.gingercuisine.ca:443",
    ];
    for (const url of production) {
      expect(() => assertStagingUrl(url), url).toThrow(/not a staging address/);
    }
  });

  it("refuses anything that is not a vercel.app preview host", () => {
    expect(() => assertStagingUrl("https://example.com")).toThrow(/not a staging address/);
    expect(() => assertStagingUrl("https://gingercuisine-staging.vercel.app.evil.example")).toThrow(
      /not a staging address/,
    );
    expect(() => assertStagingUrl("https://vercel.app")).toThrow(/not a staging address/);
  });
});
