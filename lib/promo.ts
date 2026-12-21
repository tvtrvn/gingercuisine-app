import { randomBytes } from "node:crypto";

/**
 * Pure promo-code rules. No Prisma, no I/O — the ONE implementation of
 * canonical form, code generation, and validity, shared by
 * `POST /api/order/promo-check` and the order POST so the two can never
 * disagree about whether a code is good (plan §"Validation seam").
 */

/** Crockford base32 — no confusable letters I/L/O/U. Same alphabet as `orderCode`. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Longest canonical code accepted. Mirrored by the Zod schemas on both routes. */
export const PROMO_CODE_MAX_LENGTH = 24;

const GENERATED_PREFIX = "GC";
const GENERATED_BODY_LENGTH = 8;

/** Shape a generated code takes, e.g. `GC7K2M9XPQ` -> `GC-7K2M-9XPQ`. */
const GENERATED_PATTERN = new RegExp(
  `^${GENERATED_PREFIX}[${ALPHABET}]{${GENERATED_BODY_LENGTH}}$`,
);

/**
 * Canonical form: uppercase, spaces and dashes stripped. This is what gets
 * STORED and what gets LOOKED UP — MongoDB's unique index is case-sensitive,
 * so `augustcode` and `AUGUSTCODE` would otherwise be two different rows.
 *
 * Returns null for anything that cannot be a code: empty after stripping,
 * longer than `PROMO_CODE_MAX_LENGTH`, or holding a character outside
 * `[A-Z0-9]` (which keeps regex/operator payloads out of the `findUnique`).
 */
export function normalizePromoCode(raw: string): string | null {
  const canonical = raw.toUpperCase().replace(/[\s-]+/g, "");
  if (canonical.length === 0 || canonical.length > PROMO_CODE_MAX_LENGTH) {
    return null;
  }
  if (!/^[A-Z0-9]+$/.test(canonical)) return null;
  return canonical;
}

/**
 * Display form. Generated codes get their `GC-XXXX-XXXX` grouping back so the
 * owner can read one aloud over the phone; every other code (seasonal codes
 * the owner typed, e.g. `AUGUST2026`) is shown exactly as stored.
 */
export function formatPromoCode(canonical: string): string {
  if (!GENERATED_PATTERN.test(canonical)) return canonical;
  const body = canonical.slice(GENERATED_PREFIX.length);
  return `${GENERATED_PREFIX}-${body.slice(0, 4)}-${body.slice(4)}`;
}

/**
 * One single-use code in canonical form. 8 alphabet chars = 40 bits; the
 * alphabet's 32 symbols divide 256 evenly, so `% 32` is unbiased. Duplicate
 * inserts are caught and retried against the unique index
 * (`promoStore.generateSingleUsePromo`).
 *
 * `randomBytes`, never `Math.random`: a guessable code is a free meal.
 */
export function generateSingleUseCode(): string {
  const buf = randomBytes(GENERATED_BODY_LENGTH);
  let out = GENERATED_PREFIX;
  for (let i = 0; i < GENERATED_BODY_LENGTH; i++) {
    out += ALPHABET[buf[i]! % ALPHABET.length];
  }
  return out;
}

/**
 * The subset of a `PromoCode` row that decides validity. Structural on
 * purpose: a Prisma row satisfies it without this module importing Prisma.
 */
export interface RedeemablePromo {
  kind: string; // "seasonal" | "single_use" (free-form column)
  active: boolean;
  minSubtotal: number | null;
  startsAt: Date | null;
  expiresAt: Date | null;
  redeemedAt: Date | null;
}

export type PromoRejectReason =
  | "inactive"
  | "not_started"
  | "expired"
  | "already_used"
  | "below_min";

export type PromoRedeemability =
  | { ok: true }
  | { ok: false; reason: PromoRejectReason };

/**
 * Instant comparisons only — no clock reads, no DB, no rounding. `now` and
 * `subtotal` (PRE-discount) are supplied by the caller so the check endpoint
 * and the order POST evaluate the identical predicate.
 *
 * PRECEDENCE (fixed, so the same row+cart always yields the same reason):
 * inactive > not_started > expired > already_used > below_min. The row's own
 * lifecycle outranks the cart because it is the same answer for every
 * customer; `below_min` is last because it is the only reason the customer
 * can act on, and the only one whose message is allowed to be specific
 * (owner ruling #9) — reporting it earlier would leak the state of a dead
 * code.
 *
 * Window boundaries are INCLUSIVE at both ends: a code whose `startsAt` is
 * exactly now has started, and one whose `expiresAt` is exactly now has not
 * yet expired (`expiresAt` is a Toronto end-of-day instant).
 */
export function isPromoRedeemable(
  promo: RedeemablePromo,
  now: Date,
  subtotal: number,
): PromoRedeemability {
  if (!promo.active) return { ok: false, reason: "inactive" };
  if (promo.startsAt !== null && promo.startsAt.getTime() > now.getTime()) {
    return { ok: false, reason: "not_started" };
  }
  if (promo.expiresAt !== null && promo.expiresAt.getTime() < now.getTime()) {
    return { ok: false, reason: "expired" };
  }
  if (promo.kind === "single_use" && promo.redeemedAt !== null) {
    return { ok: false, reason: "already_used" };
  }
  if (promo.minSubtotal !== null && subtotal < promo.minSubtotal) {
    return { ok: false, reason: "below_min" };
  }
  return { ok: true };
}
