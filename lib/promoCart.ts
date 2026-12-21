import { ceil2 } from "./pricing";
import { formatCurrency } from "./utils";

/**
 * Every promo decision the checkout makes, as pure functions: what a stored
 * promo is allowed to be, whether the cart still clears its minimum, what a
 * `/api/order/promo-check` answer means, and what a `POST /api/order` promo
 * rejection means. No React, no fetch, no clock — the components below this
 * module only render what these return.
 *
 * DELIBERATELY CRYPTO-FREE. It would be natural to import `normalizePromoCode`
 * from `lib/promo.ts`, but that module imports `node:crypto` for the code
 * generator and pulling it into a client component drags a crypto polyfill into
 * the browser bundle — measured at S6, where /dashboard/promos went 579 KB →
 * 960 KB. `normalizeCartPromoCode` below therefore MIRRORS it, pinned by a
 * parity test that imports both, exactly as `formatPromoCodeForDisplay` does in
 * lib/promoPresentation.ts.
 *
 * The house rule this module lives by: every ambiguous answer resolves to
 * "no discount". A malformed success body, a percent outside 1..100, a
 * `below_min` verdict with no number in it — all of them fail toward full
 * price, because the order POST is the only authority on what is charged and a
 * total the customer never saw must never be placed.
 */

// ───────────────────────── Canonical form ────────────────────────────────

/**
 * Longest canonical code accepted. MIRRORS `PROMO_CODE_MAX_LENGTH` in
 * lib/promo.ts (see the module note); the parity test pins the pair.
 */
const CART_PROMO_CODE_MAX_LENGTH = 24;

/**
 * Canonical form: uppercase, spaces and dashes stripped. Null for anything that
 * cannot be a code — empty after stripping, too long, or holding a character
 * outside `[A-Z0-9]`.
 *
 * The client normalizes for two reasons only: so the applied code renders the
 * way the server stored it, and so the string sent at submit is the string the
 * server will look up. The server normalizes again regardless — this is never
 * a security boundary.
 */
export function normalizeCartPromoCode(raw: string): string | null {
  const canonical = raw.toUpperCase().replace(/[\s-]+/g, "");
  if (
    canonical.length === 0 ||
    canonical.length > CART_PROMO_CODE_MAX_LENGTH
  ) {
    return null;
  }
  if (!/^[A-Z0-9]+$/.test(canonical)) return null;
  return canonical;
}

// ───────────────────────── The applied promo ─────────────────────────────

/**
 * What the cart holds once a code is attached. `minSubtotal` is cached from the
 * check response so every later cart change is judged locally — a quantity
 * button must never spend a request from the endpoint's 15/min budget.
 *
 * `unverified` marks the one state the plan allows to survive without a fresh
 * verdict: a persisted promo whose load-time re-check could not run (endpoint
 * 5xx / offline). Its percent is still a real percent the customer saw, so it
 * is still displayed and still sent at submit — the order POST verifies it.
 * A code that was NEVER successfully checked can never become one of these,
 * because there would be no percent to display or send.
 */
export interface AppliedPromo {
  /** Canonical form — what `normalizeCartPromoCode` returned. */
  code: string;
  /** 1..100. Guaranteed by every constructor in this module. */
  percent: number;
  /** Pre-discount subtotal the cart must reach, or null for no minimum. */
  minSubtotal: number | null;
  /** True when the last check could not run; the discount still shows. */
  unverified: boolean;
}

/** Whether the cart currently clears the code's minimum. */
export type PromoEligibility =
  | { eligible: true }
  | { eligible: false; shortBy: number };

/**
 * THE LOCAL GATE. Runs on every cart mutation, against the cached
 * `minSubtotal` — never a network call (plan §Client: "local revalidation on
 * every cart mutation … no network").
 *
 * `subtotal` is the PRE-discount subtotal, the same number the server judges
 * (`isPromoRedeemable` takes `priced.subtotal`, which `priceCart` leaves
 * pre-discount by construction), so the client and the server can only ever
 * disagree about the minimum if the owner edited the row mid-cart — which the
 * load-time re-check and the submit-time verdict both catch.
 *
 * The boundary is INCLUSIVE: a cart exactly at the minimum passes, matching
 * `isPromoRedeemable`'s `subtotal < promo.minSubtotal`.
 *
 * `shortBy` rounds UP to the cent through the shared money rounder: quoting a
 * shortfall down would name a top-up that still misses the minimum.
 */
export function promoStateForSubtotal(
  applied: AppliedPromo,
  subtotal: number,
): PromoEligibility {
  if (applied.minSubtotal === null) return { eligible: true };
  if (subtotal >= applied.minSubtotal) return { eligible: true };
  return { eligible: false, shortBy: ceil2(applied.minSubtotal - subtotal) };
}

// ───────────────────────── sessionStorage ────────────────────────────────

/**
 * Coerce a parsed sessionStorage blob back into an `AppliedPromo`, or null.
 * Same posture as `sanitizeStoredCart`: a blob we cannot fully trust is dropped
 * rather than repaired, because a half-trusted promo is a discount rendered
 * from data nobody validated.
 *
 * Anything at all wrong — not an object, an array, an uncanonical code, a
 * percent that is not an integer in 1..100, a `minSubtotal` that is neither
 * null nor a finite non-negative number — returns null and the cart loads at
 * full price. Callers get the guarantee `promoStateForSubtotal` relies on:
 * `minSubtotal` is either null or a real, finite dollar amount.
 */
export function sanitizeStoredPromo(raw: unknown): AppliedPromo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;

  if (typeof value.code !== "string") return null;
  const code = normalizeCartPromoCode(value.code);
  if (code === null) return null;

  const percent = value.percent;
  if (!isStorablePercent(percent)) return null;

  const minSubtotal = readMinSubtotal(value.minSubtotal);
  if (minSubtotal === undefined) return null;

  return {
    code,
    percent,
    minSubtotal,
    // Any non-boolean is read as "unverified" — the caveat costs a sentence of
    // copy, whereas the opposite mistake claims a verdict that never happened.
    unverified: value.unverified !== false,
  };
}

/** 1..100 whole percent — the range the Zod schema on the order POST accepts. */
function isStorablePercent(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 100
  );
}

/** A real dollar amount: finite and not negative. */
function isStorableMinSubtotal(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Read an optional minimum. `null` means "this code has no minimum" — a real,
 * expected answer — so refusal needs a third value: `undefined` says the field
 * held something we will not build a promo from.
 */
function readMinSubtotal(value: unknown): number | null | undefined {
  if (value === null) return null;
  return isStorableMinSubtotal(value) ? value : undefined;
}

// ───────────────────────── promo-check responses ─────────────────────────

/**
 * Passed as the status when `fetch` itself threw (offline, DNS, aborted). It is
 * not an HTTP status; it just routes into the same degraded branch as a 5xx.
 */
export const PROMO_CHECK_NETWORK_FAILURE = 0;

/**
 * What a `/api/order/promo-check` answer means for the cart.
 *
 * `below_min` and `degraded` both carry `promo: AppliedPromo | null` because
 * both mean different things depending on whether a percent is already known:
 *
 * - Re-checking a promo the cart already holds (load time, or after the owner
 *   may have edited the row) — the percent is known, so the code stays attached
 *   on either verdict and the customer keeps seeing a total they recognise.
 * - Applying a code for the first time — neither answer carries a percent, so
 *   there is nothing to attach and nothing to display.
 */
export type PromoCheckOutcome =
  /** Verified live at these terms. Attach or refresh. */
  | { kind: "applied"; promo: AppliedPromo }
  /** Live, but this cart is under the minimum. */
  | { kind: "below_min"; minSubtotal: number; promo: AppliedPromo | null }
  /** Dead, unknown, malformed, or refused. Detach; never re-present. */
  | { kind: "invalid" }
  /** Per-IP limit hit. Nothing was learned — leave any existing promo alone. */
  | { kind: "rate_limited" }
  /** The endpoint could not answer. */
  | { kind: "degraded"; promo: AppliedPromo | null };

/**
 * Read one check response. `code` is supplied by the caller because the
 * endpoint deliberately never echoes it back, and `known` is the promo already
 * attached FOR THAT SAME CODE (null when this is a fresh apply, or when the
 * customer is replacing one code with another).
 *
 * `discountPreview` in the success body is read and ignored on purpose: the
 * cart's discount comes from `computeCartTotals` — the shared money function —
 * so there is exactly one implementation of the percent math on this page and
 * the preview can never disagree with the row the customer reads.
 */
export function interpretPromoCheck(
  code: string,
  status: number,
  body: unknown,
  known: AppliedPromo | null = null,
): PromoCheckOutcome {
  // A 5xx (or a fetch that never completed) is an outage, not a verdict — the
  // S4 route returns 503 rather than {valid:false} for exactly this reason, so
  // a live code is never declared dead by a database blip.
  if (status <= 0 || status >= 500) {
    return {
      kind: "degraded",
      promo: known === null ? null : { ...known, unverified: true },
    };
  }
  if (status === 429) return { kind: "rate_limited" };
  // Any other non-200 (400 malformed body, 403 cross-origin) is a client bug,
  // not a promo verdict. It resolves to "no discount" like every other
  // ambiguity rather than inventing a state for it.
  if (status !== 200) return { kind: "invalid" };

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { kind: "invalid" };
  }
  const answer = body as Record<string, unknown>;

  if (answer.valid === true) {
    const percent = answer.percent;
    if (!isStorablePercent(percent)) return { kind: "invalid" };
    const minSubtotal = readMinSubtotal(answer.minSubtotal);
    if (minSubtotal === undefined) return { kind: "invalid" };
    return {
      kind: "applied",
      promo: { code, percent, minSubtotal, unverified: false },
    };
  }

  // The one carve-out (owner ruling #9): a `below_min` answer only ever comes
  // from an otherwise-LIVE code, so naming the minimum leaks nothing. Without a
  // usable number there is no sentence to say, and it collapses into the
  // generic answer rather than printing "$NaN".
  if (answer.valid === false && answer.reason === "below_min") {
    const min = answer.minSubtotal;
    if (!isStorableMinSubtotal(min)) return { kind: "invalid" };
    return {
      kind: "below_min",
      minSubtotal: min,
      // The code is alive; only this cart is too small. Keeping it attached
      // (with the minimum the server just quoted) means the customer adds one
      // more dish and the discount reappears on its own.
      promo:
        known === null
          ? null
          : { ...known, minSubtotal: min, unverified: false },
    };
  }

  // `{valid: false}` — the byte-identical generic answer every dead code gets.
  return { kind: "invalid" };
}

// ───────────────────────── order-POST rejections ─────────────────────────

/**
 * The two promo rejections `POST /api/order` can answer with. Null from
 * `interpretOrderPromoRejection` means "not a promo rejection" — the caller
 * keeps its existing error handling for sold-out lines, closed hours and the
 * rest.
 */
export type PromoOrderRejection =
  /** Detach, re-price at full price, ask for one more tap. */
  | { kind: "invalid" }
  /**
   * The owner edited the code mid-cart. Re-present at `percent`, and adopt
   * `minSubtotal` (null = no minimum) so the local gate tracks the row's
   * CURRENT restriction, not the one cached at apply time.
   */
  | { kind: "changed"; percent: number; minSubtotal: number | null };

/**
 * Read a rejected order response. Only a 400 can be a promo rejection; the
 * route's other statuses (403 origin, 429 limit, 503 hours/collision, 500) are
 * about something else entirely.
 *
 * A `PROMO_CHANGED` with no usable percent in it is treated as `invalid`. The
 * alternative — re-presenting at a percent we made up — would show the customer
 * a total the server never agreed to, and the whole point of this exchange is
 * that nothing gets placed at a price they did not see.
 */
export function interpretOrderPromoRejection(
  status: number,
  body: unknown,
): PromoOrderRejection | null {
  if (status !== 400) return null;
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const error = (body as Record<string, unknown>).error;

  if (error === "PROMO_INVALID") return { kind: "invalid" };
  if (error === "PROMO_CHANGED") {
    const percent = (body as Record<string, unknown>).percent;
    if (!isStorablePercent(percent)) return { kind: "invalid" };
    // The server sends the row's current minSubtotal alongside the percent so
    // the local gate is refreshed with truth, not left on a stale cache. An
    // unusable value degrades to "no known minimum" — the server still judges.
    const minSubtotal = readMinSubtotal(
      (body as Record<string, unknown>).minSubtotal,
    );
    return {
      kind: "changed",
      percent,
      minSubtotal: minSubtotal === undefined ? null : minSubtotal,
    };
  }
  return null;
}

// ───────────────────────── Copy ──────────────────────────────────────────

/**
 * The customer-facing promo strings the checkout AND the e2e specs both
 * assert, in one place so they cannot drift. (A few purely structural bits —
 * the disclosure label, field label, button captions — live inline in
 * CartSummary; the e2e re-types those knowingly.) Wording is the council's
 * (plan §Client); the two marked below are this slice's.
 */
export const PROMO_COPY = {
  /** Everything the customer can fix by retyping. */
  genericFailure: "That code didn't work. Check the spelling and try again.",
  rateLimited: "Too many attempts. Please wait a minute and try again.",
  /**
   * A code the cart already holds, whose re-check could not run. Truthful
   * because the percent is known, the discount is still displayed, and the
   * order POST really will verify it.
   */
  degradedKept:
    "We couldn't check your code right now. It will be verified when you place your order.",
  /**
   * S7 DEVIATION (reported): a code that has NEVER checked out cannot promise
   * submit-time verification. `orderRequestSchema` rejects a promo code sent
   * without the percent the customer was shown ("half a promo is not a promo"),
   * and an unchecked code has no percent — so the plan's single degraded
   * sentence would be a promise the submit contract cannot keep.
   */
  degradedUnattached:
    "We couldn't check your code right now. Please try again in a moment.",
  // Accurate whether the apply was never attempted OR attempted and failed —
  // both leave visible text in the field with no discount attached.
  typedNotApplied:
    "Apply or clear the promo code you typed before placing your order.",
} as const;

/** The one rejection the customer can act on (owner ruling #9). */
export function promoBelowMinMessage(minSubtotal: number): string {
  return `This code needs a minimum order of ${formatCurrency(
    minSubtotal,
  )} (before tax).`;
}

/** Replaces the discount row while the cart sits under the minimum. */
export function promoShortByHint(shortBy: number): string {
  return `Add ${formatCurrency(shortBy)} more to use this code`;
}

/** Announced through the summary's polite live region on a successful apply. */
export function promoAppliedMessage(code: string, percent: number): string {
  return `Promo code ${code} applied — ${percent}% off.`;
}

/**
 * The discount row's label. The minus is U+2212 MINUS SIGN in the text itself,
 * so the row reads as a subtraction without relying on colour (a11y floor).
 */
export function promoDiscountLabel(code: string, percent: number): string {
  return `Discount (${code} −${percent}%)`;
}

/** The dismissible load-time notice — never a silently changed total. */
export function promoRemovedNotice(code: string): string {
  return `Your promo code ${code} is no longer valid and was removed.`;
}

/**
 * `PROMO_INVALID` at submit. Says plainly that nothing was placed, names the
 * total that WILL be charged, and asks for one more deliberate tap.
 */
export function promoRejectedAtSubmitMessage(newTotal: number): string {
  return `That promo code is no longer valid, so we haven't placed your order yet. Your new total is ${formatCurrency(
    newTotal,
  )} — review it and tap Place order again.`;
}

/** `PROMO_CHANGED` at submit: the owner edited the code mid-cart. */
export function promoChangedAtSubmitMessage(
  code: string,
  percent: number,
  newTotal: number,
): string {
  return `${code} is now ${percent}% off, so we haven't placed your order yet. Your new total is ${formatCurrency(
    newTotal,
  )} — review it and tap Place order again.`;
}
