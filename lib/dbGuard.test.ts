import { describe, expect, it } from "vitest";
import {
  PRODUCTION_DB_NAME,
  assertE2eDatabase,
  assertPreviewNotOnProductionDb,
  dbNameFromUrl,
} from "./dbGuard";

const HOST = "mongodb+srv://user:pw@cluster0.abc.mongodb.net";

describe("dbNameFromUrl", () => {
  it("returns null for undefined, empty, unparseable, or no database segment", () => {
    expect(dbNameFromUrl(undefined)).toBeNull();
    expect(dbNameFromUrl("")).toBeNull();
    expect(dbNameFromUrl("not a url")).toBeNull();
    expect(dbNameFromUrl(HOST)).toBeNull();
    expect(dbNameFromUrl(`${HOST}/`)).toBeNull();
    expect(dbNameFromUrl(`${HOST}/?retryWrites=true`)).toBeNull();
  });

  it("reads the name from mongodb+srv and mongodb urls", () => {
    expect(dbNameFromUrl(`${HOST}/gingercuisine`)).toBe("gingercuisine");
    expect(dbNameFromUrl("mongodb://u:p@h1:27017,h2:27017/mydb")).toBe("mydb");
  });

  it("ignores the query string and a trailing slash", () => {
    expect(dbNameFromUrl(`${HOST}/gingercuisine?x=1&retryWrites=true`)).toBe(
      "gingercuisine",
    );
    expect(dbNameFromUrl(`${HOST}/gingercuisine/`)).toBe("gingercuisine");
  });

  it("handles percent-encoded credentials with @ and /", () => {
    expect(
      dbNameFromUrl("mongodb+srv://u:p%40ss%2Fword@h.mongodb.net/gc_e2e?a=b"),
    ).toBe("gc_e2e");
  });
});

describe("assertPreviewNotOnProductionDb", () => {
  it("does nothing outside preview", () => {
    const url = `${HOST}/${PRODUCTION_DB_NAME}`;
    expect(() => assertPreviewNotOnProductionDb("production", url)).not.toThrow();
    expect(() => assertPreviewNotOnProductionDb("development", url)).not.toThrow();
    expect(() => assertPreviewNotOnProductionDb(undefined, url)).not.toThrow();
  });

  it("allows preview on a non-production, missing or unparseable database", () => {
    expect(() =>
      assertPreviewNotOnProductionDb("preview", `${HOST}/gingercuisine_staging`),
    ).not.toThrow();
    expect(() =>
      assertPreviewNotOnProductionDb("preview", `${HOST}/gingercuisine_e2e`),
    ).not.toThrow();
    expect(() => assertPreviewNotOnProductionDb("preview", undefined)).not.toThrow();
    expect(() => assertPreviewNotOnProductionDb("preview", "garbage")).not.toThrow();
  });

  it("throws in preview on the production database, however the url is shaped", () => {
    for (const suffix of [
      "/gingercuisine",
      "/gingercuisine?x=1",
      "/gingercuisine/",
      "/Gingercuisine",
    ]) {
      expect(() =>
        assertPreviewNotOnProductionDb("preview", `${HOST}${suffix}`),
      ).toThrow(/gingercuisine/i);
    }
  });

  it("never puts the url or password in the message", () => {
    const secret = "S3cretPw-gingercuisine";
    const url = `mongodb+srv://user:${secret}@h.mongodb.net/gingercuisine`;
    let message = "";
    try {
      assertPreviewNotOnProductionDb("preview", url);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain(secret);
    expect(message).not.toContain("user:");
    expect(message).not.toContain("mongodb");
  });
});

describe("assertE2eDatabase", () => {
  it("passes for a name ending in _e2e", () => {
    expect(() => assertE2eDatabase(`${HOST}/gingercuisine_e2e`)).not.toThrow();
    expect(() => assertE2eDatabase(`${HOST}/gingercuisine_e2e?x=1`)).not.toThrow();
  });

  it("throws for production, staging, no name, undefined, or a name without the underscore", () => {
    expect(() => assertE2eDatabase(`${HOST}/gingercuisine`)).toThrow();
    expect(() => assertE2eDatabase(`${HOST}/gingercuisine_staging`)).toThrow();
    expect(() => assertE2eDatabase(`${HOST}/gingercuisine_e2e_old`)).toThrow();
    expect(() => assertE2eDatabase(`${HOST}/gingercuisinee2e`)).toThrow();
    expect(() => assertE2eDatabase(HOST)).toThrow();
    expect(() => assertE2eDatabase(undefined)).toThrow();
  });

  it("never puts the url or password in the message", () => {
    const secret = "S3cretPw-gingercuisine";
    let message = "";
    try {
      assertE2eDatabase(`mongodb+srv://user:${secret}@h.mongodb.net/gingercuisine`);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain(secret);
    expect(message).not.toContain("mongodb");
  });
});

// Added after the adversarial validation of 2026-12-19.
describe("guard hardening", () => {
  it("blocks the production database despite stray whitespace, control characters or encoded credentials", () => {
    const disguised = [
      `${HOST}/gingercuisine\n`,
      `${HOST}/gingercuisine\r\n`,
      `${HOST}/gingercuisine `,
      ` ${HOST}/gingercuisine`,
      `${HOST}/gingercuisine%00`,
      "mongodb+srv://user:p%40ss%2Fword@cluster0.abc.mongodb.net/gingercuisine",
    ];
    for (const url of disguised) {
      expect(
        () => assertPreviewNotOnProductionDb("preview", url),
        JSON.stringify(url),
      ).toThrow(/production database/);
    }
  });

  it("still tells a staging name apart when it carries the same stray characters", () => {
    expect(() =>
      assertPreviewNotOnProductionDb("preview", `${HOST}/gingercuisine_staging\n`),
    ).not.toThrow();
    expect(dbNameFromUrl(`${HOST}/gingercuisine_e2e \n`)).toBe("gingercuisine_e2e");
  });

  it("assertE2eDatabase echoes nothing parsed from the url", () => {
    // A raw "/" in the password with no database segment used to print "ss@host".
    let message = "";
    try {
      assertE2eDatabase("mongodb+srv://user:pa/ss@cluster0.abc.mongodb.net");
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("_e2e");
    expect(message).not.toContain("ss@");
    expect(message).not.toContain("cluster0");
  });
});
