import { describe, it, expect } from "vitest";
import { formatPromoCode, generateSingleUseCode } from "./promo";
import {
  formatPromoCodeForDisplay,
  formatPromoDateTime,
  formatPromoDay,
  formatPromoDayInput,
  formatPromoLastUsed,
  formatPromoShortDay,
  formatPromoWindow,
  promoChip,
  promoErrorMessage,
  promoKindLabel,
  toPromoRow,
  type PromoChipKind,
  type PromoRow,
} from "./promoPresentation";

/**
 * Toronto is UTC−4 on these dates (EDT), so every instant below is written in
 * UTC and read back as the Toronto day the owner meant. `NOW` is Aug 15 2026,
 * 12:00 noon in Toronto.
 */
const NOW = new Date("2026-08-15T16:00:00.000Z");
/** End of Aug 9 Toronto — the instant `expiresAt: 2026-08-09` stores. */
const PAST_END = "2026-08-10T03:59:59.999Z";
/** Start of Sep 1 Toronto. */
const FUTURE_START = "2026-09-01T04:00:00.000Z";
/** Aug 1 Toronto, already begun. */
const PAST_START = "2026-08-01T04:00:00.000Z";

function row(overrides: Partial<PromoRow> = {}): PromoRow {
  return {
    id: "aaaaaaaaaaaaaaaaaaaaaaaa",
    code: "AUGUST2026",
    label: null,
    percent: 10,
    kind: "seasonal",
    active: true,
    minSubtotal: null,
    startsAt: null,
    expiresAt: null,
    redeemedAt: null,
    redeemedByOrderCode: null,
    timesRedeemed: 0,
    lastRedeemedAt: null,
    ...overrides,
  };
}

/**
 * ICU renders some separators as narrow no-break spaces, and which ones it
 * picks moves between Node versions. Collapsing whitespace lets these stay
 * exact-string assertions without pinning an ICU release.
 */
function spaces(text: string): string {
  return text.replace(/\s+/g, " ");
}

describe("promoChip precedence", () => {
  /**
   * Each row carries ITS condition PLUS every lower-precedence one, so the
   * expected chip can only be produced by the plan's order winning:
   * Used > Expired > Scheduled > Off > Active.
   */
  const matrix: { expected: PromoChipKind; overrides: Partial<PromoRow> }[] = [
    {
      expected: "used",
      overrides: {
        kind: "single_use",
        redeemedAt: "2026-08-12T18:00:00.000Z",
        expiresAt: PAST_END,
        startsAt: FUTURE_START,
        active: false,
      },
    },
    {
      expected: "expired",
      overrides: { expiresAt: PAST_END, startsAt: FUTURE_START, active: false },
    },
    { expected: "scheduled", overrides: { startsAt: FUTURE_START, active: false } },
    { expected: "off", overrides: { active: false } },
    { expected: "active", overrides: {} },
  ];

  for (const { expected, overrides } of matrix) {
    it(`shows "${expected}" over everything below it`, () => {
      expect(promoChip(row(overrides), NOW).kind).toBe(expected);
    });
  }

  it("shows Used for a code that was burned AND has since expired", () => {
    const chip = promoChip(
      row({
        kind: "single_use",
        redeemedAt: "2026-08-05T18:00:00.000Z",
        expiresAt: PAST_END,
      }),
      NOW,
    );
    expect(chip.kind).toBe("used");
    expect(chip.label).toBe("Used");
  });

  it("shows Scheduled for a code that is off AND starts later", () => {
    const chip = promoChip(row({ active: false, startsAt: FUTURE_START }), NOW);
    expect(chip.kind).toBe("scheduled");
    expect(chip.label).toBe("Starts Sep 1");
  });

  it("does not call a seasonal code Used, however it was redeemed", () => {
    // `redeemedAt` only retires single-use codes — the same `kind` gate
    // `isPromoRedeemable` applies. A seasonal code with redemption history is
    // still live.
    const chip = promoChip(
      row({
        kind: "seasonal",
        redeemedAt: "2026-08-05T18:00:00.000Z",
        timesRedeemed: 12,
      }),
      NOW,
    );
    expect(chip.kind).toBe("active");
  });

  it("treats both window ends as inclusive, like isPromoRedeemable", () => {
    const expiringNow = row({ expiresAt: NOW.toISOString() });
    expect(promoChip(expiringNow, NOW).kind).toBe("active");

    const startingNow = row({ startsAt: NOW.toISOString() });
    expect(promoChip(startingNow, NOW).kind).toBe("active");

    // One millisecond past each edge flips it.
    expect(
      promoChip(row({ expiresAt: new Date(NOW.getTime() - 1).toISOString() }), NOW)
        .kind,
    ).toBe("expired");
    expect(
      promoChip(row({ startsAt: new Date(NOW.getTime() + 1).toISOString() }), NOW)
        .kind,
    ).toBe("scheduled");
  });

  it("names the Toronto start day, not the UTC one", () => {
    // Sep 1 03:00 UTC is Aug 31, 11pm in Toronto. A UTC-rendered chip would
    // promise the customer a different day than the store honours.
    const chip = promoChip(row({ startsAt: "2026-09-01T03:00:00.000Z" }), NOW);
    expect(chip.label).toBe("Starts Aug 31");
  });

  it("gives every state a text label, so colour is never the only signal", () => {
    for (const { overrides } of matrix) {
      const chip = promoChip(row(overrides), NOW);
      expect(chip.label.trim().length).toBeGreaterThan(0);
    }
  });

  it("ignores an unreadable date rather than inventing a state", () => {
    const chip = promoChip(
      row({ expiresAt: "not-a-date", startsAt: "also-not-a-date" }),
      NOW,
    );
    expect(chip.kind).toBe("active");
  });

  it("still reads Off when an unreadable date sits on a switched-off code", () => {
    expect(
      promoChip(row({ active: false, expiresAt: "not-a-date" }), NOW).kind,
    ).toBe("off");
  });
});

describe("toPromoRow", () => {
  const stored = {
    id: "bbbbbbbbbbbbbbbbbbbbbbbb",
    code: "GC7K2M9XPQ",
    label: "Table 4 apology",
    percent: 15,
    kind: "single_use",
    active: true,
    minSubtotal: 25,
    startsAt: new Date(PAST_START),
    expiresAt: new Date(PAST_END),
    redeemedAt: new Date("2026-08-12T18:00:00.000Z"),
    claimToken: "5f7c1e2a-secret-claim-token",
    redeemedByOrderCode: "GC7QX4",
    timesRedeemed: 1,
    lastRedeemedAt: new Date("2026-08-12T18:00:00.000Z"),
    createdAt: new Date(PAST_START),
    updatedAt: new Date(PAST_START),
  };

  it("never carries claimToken into the browser", () => {
    const mapped = toPromoRow(stored);
    expect(Object.keys(mapped)).not.toContain("claimToken");
    expect(JSON.stringify(mapped)).not.toContain("secret-claim-token");
  });

  it("normalizes Dates to ISO strings", () => {
    const mapped = toPromoRow(stored);
    expect(mapped.startsAt).toBe(PAST_START);
    expect(mapped.redeemedAt).toBe("2026-08-12T18:00:00.000Z");
    expect(mapped.expiresAt).toBe(PAST_END);
  });

  it("passes ISO strings through unchanged, so a re-GET matches the first render", () => {
    const fromJson = toPromoRow({ ...stored, startsAt: PAST_START, expiresAt: null });
    expect(fromJson.startsAt).toBe(PAST_START);
    expect(fromJson.expiresAt).toBeNull();
    expect(toPromoRow(stored).startsAt).toBe(fromJson.startsAt);
  });

  it("keeps the fields the table actually shows", () => {
    const mapped = toPromoRow(stored);
    expect(mapped.code).toBe("GC7K2M9XPQ");
    expect(mapped.percent).toBe(15);
    expect(mapped.minSubtotal).toBe(25);
    expect(mapped.timesRedeemed).toBe(1);
    expect(mapped.redeemedByOrderCode).toBe("GC7QX4");
  });
});

describe("date formatting (Toronto)", () => {
  it("reads a stored end-of-day instant as the day the owner picked", () => {
    // 2026-09-01T03:59:59.999Z IS "through Aug 31" in Toronto.
    expect(formatPromoDay("2026-09-01T03:59:59.999Z")).toBe("Aug 31, 2026");
    expect(formatPromoShortDay("2026-09-01T03:59:59.999Z")).toBe("Aug 31");
  });

  it("round-trips an instant back to the day string the API expects", () => {
    expect(formatPromoDayInput("2026-09-01T03:59:59.999Z")).toBe("2026-08-31");
    expect(formatPromoDayInput(PAST_START)).toBe("2026-08-01");
    expect(formatPromoDayInput(null)).toBe("");
    expect(formatPromoDayInput("nonsense")).toBe("");
  });

  it("prints a last-used timestamp in Toronto time", () => {
    expect(spaces(formatPromoDateTime("2026-08-31T23:15:00.000Z"))).toBe(
      "Aug 31, 2026, 7:15 PM",
    );
  });

  it("shows a dash instead of throwing on an unreadable date", () => {
    expect(formatPromoDay("not-a-date")).toBe("—");
    expect(formatPromoDateTime("")).toBe("—");
  });

  it("describes every shape of window", () => {
    expect(formatPromoWindow(row({ startsAt: PAST_START, expiresAt: PAST_END }))).toBe(
      "Aug 1, 2026 – Aug 9, 2026",
    );
    expect(formatPromoWindow(row({ expiresAt: PAST_END }))).toBe("Through Aug 9, 2026");
    expect(formatPromoWindow(row({ startsAt: PAST_START }))).toBe("From Aug 1, 2026");
    expect(formatPromoWindow(row())).toBe("No date limit");
  });

  it("says Never for a code nobody has used", () => {
    expect(formatPromoLastUsed(row())).toBe("Never");
    expect(
      spaces(formatPromoLastUsed(row({ lastRedeemedAt: "2026-08-31T23:15:00.000Z" }))),
    ).toBe("Aug 31, 2026, 7:15 PM");
  });
});

describe("promoKindLabel", () => {
  it("uses the owner's words", () => {
    expect(promoKindLabel("single_use")).toBe("One-time");
    expect(promoKindLabel("seasonal")).toBe("Seasonal");
  });
});

/**
 * The dashboard cannot import lib/promo.ts (its `node:crypto` import drags a
 * crypto polyfill into the browser bundle), so `formatPromoCodeForDisplay`
 * repeats four lines of grouping. This suite is what stops the copy drifting:
 * it imports BOTH and fails the moment they disagree.
 */
describe("formatPromoCodeForDisplay parity with lib/promo formatPromoCode", () => {
  it("matches on freshly generated codes", () => {
    for (let i = 0; i < 200; i++) {
      const code = generateSingleUseCode();
      expect(formatPromoCodeForDisplay(code)).toBe(formatPromoCode(code));
    }
  });

  it("matches on the shapes a generated code is NOT", () => {
    const cases = [
      "AUGUST2026",
      "GC", // prefix alone
      "GC7K2M9X", // body too short
      "GC7K2M9XPQR", // body too long
      "XX7K2M9XPQ", // wrong prefix
      "GCIIIIIIII", // I is not in the alphabet
      "GCLLLLLLLL", // nor L
      "GCOOOOOOOO", // nor O
      "GCUUUUUUUU", // nor U
      "GC7K2M9XPI", // one excluded letter at the end
      "gc7k2m9xpq", // not canonical form
      "",
    ];
    for (const code of cases) {
      expect(formatPromoCodeForDisplay(code)).toBe(formatPromoCode(code));
    }
  });

  it("matches across a sweep of every alphabet character in every position", () => {
    const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
    for (const char of chars) {
      for (let position = 0; position < 8; position++) {
        const body = "7K2M9XPQ".split("");
        body[position] = char;
        const code = `GC${body.join("")}`;
        expect(formatPromoCodeForDisplay(code)).toBe(formatPromoCode(code));
      }
    }
  });

  it("still groups a generated code, so the parity is not two no-ops", () => {
    expect(formatPromoCodeForDisplay("GC7K2M9XPQ")).toBe("GC-7K2M-9XPQ");
  });
});

describe("promoErrorMessage", () => {
  it("passes a hand-written sentence through (duplicate, release, rate limit)", () => {
    expect(
      promoErrorMessage(
        { error: 'A promo code called "AUGUST2026" already exists. Pick a different code.' },
        409,
      ),
    ).toBe('A promo code called "AUGUST2026" already exists. Pick a different code.');
    expect(
      promoErrorMessage(
        { error: "That code isn't marked as used right now, so there's nothing to release." },
        409,
      ),
    ).toBe("That code isn't marked as used right now, so there's nothing to release.");
  });

  it("renders Zod's flatten() shape as sentences, not [object Object]", () => {
    const message = promoErrorMessage(
      {
        error: {
          formErrors: [],
          fieldErrors: { percent: ["Use a whole number, like 15."] },
        },
      },
      400,
    );
    expect(message).toBe("Use a whole number, like 15.");
  });

  it("collects form-level and field-level messages together", () => {
    const message = promoErrorMessage(
      {
        error: {
          formErrors: ["No changes provided."],
          fieldErrors: {
            code: ["Too small: expected string to have >=1 characters"],
            expiresAt: ["Use a date like 2026-08-31."],
          },
        },
      },
      400,
    );
    expect(message).toContain("No changes provided.");
    expect(message).toContain("Use a date like 2026-08-31.");
  });

  it("falls back to the status when the body carries nothing usable", () => {
    expect(promoErrorMessage({ error: { formErrors: [], fieldErrors: {} } }, 400)).toBe(
      "Request failed (400).",
    );
    expect(promoErrorMessage(null, 429)).toBe(
      "Too many updates in a short time. Slow down a bit.",
    );
    expect(promoErrorMessage(null, 401)).toBe(
      "Your session expired. Sign in again to keep making changes.",
    );
    expect(promoErrorMessage(null, 500)).toBe("Request failed (500).");
  });

  it("never shows the owner a stringified object", () => {
    const hostile: unknown[] = [
      null,
      undefined,
      "plain string body",
      { error: {} },
      { error: [] },
      { error: { formErrors: [""], fieldErrors: { a: [null, 3] } } },
      { error: { fieldErrors: "not an object" } },
      { error: 42 },
      { error: "   " },
      { nothing: true },
    ];
    for (const payload of hostile) {
      const message = promoErrorMessage(payload, 400);
      expect(message).not.toContain("object Object");
      expect(message.trim().length).toBeGreaterThan(0);
    }
  });
});
