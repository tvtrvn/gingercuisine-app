// C4 (U): unicode through normalizePromoCode. Pure, no database.
import { describe, expect, it } from "vitest";
import { normalizePromoCode } from "./promo";

describe("C4 normalizePromoCode with hostile unicode", () => {
  it("rejects (null) fullwidth, zero-width, RTL override, NUL, emoji, combining marks", () => {
    for (const raw of [
      "ＨＸＡ１",
      "AB\u200bCD",
      "\u202eABCD",
      "AB\u0000CD",
      "ABCD\u{1F600}",
      "ABCD\u0301",
      "ABＣD",
    ]) {
      expect(normalizePromoCode(raw), JSON.stringify(raw)).toBeNull();
    }
  });
  it("accepts only the documented transform: upper-case + strip spaces/dashes", () => {
    expect(normalizePromoCode(" ab-cd 12 ")).toBe("ABCD12");
    expect(normalizePromoCode("")).toBeNull();
    expect(normalizePromoCode(" - - ")).toBeNull();
    expect(normalizePromoCode("A".repeat(25))).toBeNull();
  });
});
