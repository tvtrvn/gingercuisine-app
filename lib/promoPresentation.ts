/**
 * Pure presentation rules for the promo dashboard: the ONE chip a row shows,
 * the dates it prints, the words it uses, and the fields the browser is allowed
 * to hold. No React, no Prisma, no clock reads — `now` is always supplied by the
 * caller, so the table and its tests evaluate the identical predicate.
 *
 * Toronto is pinned here rather than read from `HOURS_TIMEZONE` (lib/hours.ts):
 * that value comes from the server environment, which a client bundle cannot
 * see, so importing it would silently render the owner's table in whatever the
 * browser's timezone happens to be while `/api/dashboard/promos` wrote Toronto
 * end-of-day instants.
 */

/** Display timezone for every promo date the owner reads. */
const PROMO_TIMEZONE = "America/Toronto";

/** Shown when a stored date cannot be parsed — a bad row, never a broken page. */
const UNKNOWN_DATE = "—";

// ───────────────────────── Row shape ─────────────────────────────────────

/**
 * What the dashboard is allowed to know about a promo code.
 *
 * Dates are ISO strings because the same rows arrive two ways — Prisma `Date`s
 * on the server render, JSON strings from the manager's refresh re-GET — and a
 * table that had to cope with both shapes is a bug waiting for the second one.
 *
 * `claimToken` is deliberately absent. It is the secret that releases a claim;
 * `GET /api/dashboard/promos` returns whole rows, and `toPromoRow` is the seam
 * that drops it before it can reach the browser.
 */
export interface PromoRow {
  id: string;
  code: string;
  label: string | null;
  percent: number;
  kind: string; // "seasonal" | "single_use" (free-form column)
  active: boolean;
  minSubtotal: number | null;
  startsAt: string | null;
  expiresAt: string | null;
  redeemedAt: string | null;
  redeemedByOrderCode: string | null;
  timesRedeemed: number;
  lastRedeemedAt: string | null;
}

/**
 * Structural input: a Prisma `PromoCode` (Dates) and a parsed API response
 * (strings) both satisfy it, so one mapper serves both sides without this
 * module importing Prisma.
 */
export interface PromoRowSource {
  id: string;
  code: string;
  label: string | null;
  percent: number;
  kind: string;
  active: boolean;
  minSubtotal: number | null;
  startsAt: Date | string | null;
  expiresAt: Date | string | null;
  redeemedAt: Date | string | null;
  redeemedByOrderCode: string | null;
  timesRedeemed: number;
  lastRedeemedAt: Date | string | null;
}

function toIso(value: Date | string | null): string | null {
  if (value === null) return null;
  return typeof value === "string" ? value : value.toISOString();
}

/** Narrow a stored row to what the dashboard renders. Drops `claimToken`. */
export function toPromoRow(source: PromoRowSource): PromoRow {
  return {
    id: source.id,
    code: source.code,
    label: source.label,
    percent: source.percent,
    kind: source.kind,
    active: source.active,
    minSubtotal: source.minSubtotal,
    startsAt: toIso(source.startsAt),
    expiresAt: toIso(source.expiresAt),
    redeemedAt: toIso(source.redeemedAt),
    redeemedByOrderCode: source.redeemedByOrderCode,
    timesRedeemed: source.timesRedeemed,
    lastRedeemedAt: toIso(source.lastRedeemedAt),
  };
}

// ───────────────────────── Status chip ───────────────────────────────────

export type PromoChipKind = "used" | "expired" | "scheduled" | "off" | "active";
export type PromoChipTone = "neutral" | "info" | "warning" | "success";

export interface PromoChip {
  kind: PromoChipKind;
  /** Always rendered as text — the chip is never colour-only. */
  label: string;
  tone: PromoChipTone;
}

/** Milliseconds for a stored ISO string; `null` for absent OR unparseable. */
function instant(iso: string | null): number | null {
  if (iso === null) return null;
  const ms = new Date(iso).getTime();
  return Number.isNaN(ms) ? null : ms;
}

/**
 * The ONE chip that explains what a customer typing this code right now would
 * get. Precedence is the plan's, literally:
 *
 *     Used > Expired > Scheduled > Off > Active
 *
 * A row that is several things at once shows the one nearest the top of that
 * list: a one-time code that was burned AND has since expired reads "Used"
 * (the reason it can never work again), and an off code with a future start
 * date reads "Starts Aug 1".
 *
 * Window comparisons are inclusive at both ends and "used" is gated on `kind`,
 * mirroring `isPromoRedeemable` — the chip and the checkout must never disagree
 * about the same row.
 */
export function promoChip(promo: PromoRow, now: Date): PromoChip {
  const at = now.getTime();

  if (promo.kind === "single_use" && promo.redeemedAt !== null) {
    return { kind: "used", label: "Used", tone: "neutral" };
  }

  const expiresAt = instant(promo.expiresAt);
  if (expiresAt !== null && expiresAt < at) {
    return { kind: "expired", label: "Expired", tone: "neutral" };
  }

  const startsAtIso = promo.startsAt;
  if (startsAtIso !== null) {
    const startsAt = instant(startsAtIso);
    if (startsAt !== null && startsAt > at) {
      return {
        kind: "scheduled",
        label: `Starts ${formatPromoShortDay(startsAtIso)}`,
        tone: "info",
      };
    }
  }

  if (!promo.active) return { kind: "off", label: "Off", tone: "warning" };

  return { kind: "active", label: "Active", tone: "success" };
}

// ───────────────────────── Dates and labels ──────────────────────────────

function render(
  iso: string,
  locale: string,
  options: Intl.DateTimeFormatOptions,
): string | null {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  return new Intl.DateTimeFormat(locale, {
    ...options,
    timeZone: PROMO_TIMEZONE,
  }).format(at);
}

/** `Aug 1` — the scheduled chip's date. */
export function formatPromoShortDay(iso: string): string {
  return render(iso, "en-US", { month: "short", day: "numeric" }) ?? UNKNOWN_DATE;
}

/** `Aug 31, 2026` — a stored instant read as the Toronto day it falls on. */
export function formatPromoDay(iso: string): string {
  return (
    render(iso, "en-US", { month: "short", day: "numeric", year: "numeric" }) ??
    UNKNOWN_DATE
  );
}

/** `Aug 31, 2026, 7:15 PM` — last-used and audit timestamps. */
export function formatPromoDateTime(iso: string): string {
  return (
    render(iso, "en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }) ?? UNKNOWN_DATE
  );
}

/**
 * `2026-08-31` for an `<input type="date">` — the Toronto day, which is exactly
 * the day string the API's write boundary expects back. Empty for no date, so
 * the input renders blank rather than "Invalid Date".
 */
export function formatPromoDayInput(iso: string | null): string {
  if (iso === null) return "";
  return (
    render(iso, "en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }) ??
    ""
  );
}

/** `Aug 1, 2026 – Aug 31, 2026`, or whichever end the owner actually set. */
export function formatPromoWindow(promo: PromoRow): string {
  const { startsAt, expiresAt } = promo;
  if (startsAt !== null && expiresAt !== null) {
    return `${formatPromoDay(startsAt)} – ${formatPromoDay(expiresAt)}`;
  }
  if (expiresAt !== null) return `Through ${formatPromoDay(expiresAt)}`;
  if (startsAt !== null) return `From ${formatPromoDay(startsAt)}`;
  return "No date limit";
}

/** The last-used cell: a Toronto timestamp, or `Never`. */
export function formatPromoLastUsed(promo: PromoRow): string {
  return promo.lastRedeemedAt === null
    ? "Never"
    : formatPromoDateTime(promo.lastRedeemedAt);
}

/** `Seasonal` / `One-time` — the owner's words for `kind`. */
export function promoKindLabel(kind: string): string {
  return kind === "single_use" ? "One-time" : "Seasonal";
}

/** Crockford base32 minus I/L/O/U — the generator's alphabet, as a character class. */
const GENERATED_DISPLAY_PATTERN = /^GC[0-9A-HJKMNP-TV-Z]{8}$/;

/**
 * Display form: a generated code gets its `GC-XXXX-XXXX` grouping back so the
 * owner can read one aloud over the phone; every other code (`AUGUST2026`) is
 * shown exactly as stored.
 *
 * This MIRRORS `formatPromoCode` in lib/promo.ts instead of calling it, and the
 * reason is measured, not stylistic: that module imports `node:crypto` for the
 * code generator, and importing it from a client component pulls a crypto
 * polyfill into the browser bundle (/dashboard/promos first load went 579 KB →
 * 960 KB). The two implementations are pinned together by a parity test that
 * imports BOTH — the moment the generated shape changes, that test fails before
 * the dashboard can start printing codes the audit log spells differently.
 */
export function formatPromoCodeForDisplay(canonical: string): string {
  if (!GENERATED_DISPLAY_PATTERN.test(canonical)) return canonical;
  return `${canonical.slice(0, 2)}-${canonical.slice(2, 6)}-${canonical.slice(6)}`;
}

// ───────────────────────── API error rendering ───────────────────────────

/**
 * The promos API answers a rejected request in TWO shapes: a hand-written
 * sentence (`{error: "…"}` — duplicates, backwards windows, nothing-to-release,
 * rate limits) and Zod's `flatten()` object (`{error: {formErrors, fieldErrors}}`).
 * Printing the second one straight would show the owner "[object Object]", so
 * both collapse to a sentence here.
 *
 * `payload` is whatever the response body parsed to — including `null` when
 * there was no body at all.
 */
export function promoErrorMessage(payload: unknown, status: number): string {
  const error =
    payload !== null && typeof payload === "object"
      ? (payload as { error?: unknown }).error
      : undefined;

  if (typeof error === "string" && error.trim() !== "") return error;

  if (error !== null && typeof error === "object") {
    const flattened = error as { formErrors?: unknown; fieldErrors?: unknown };
    const messages: string[] = [];
    if (Array.isArray(flattened.formErrors)) {
      for (const message of flattened.formErrors) {
        if (typeof message === "string" && message.trim() !== "") {
          messages.push(message);
        }
      }
    }
    if (flattened.fieldErrors !== null && typeof flattened.fieldErrors === "object") {
      for (const list of Object.values(
        flattened.fieldErrors as Record<string, unknown>,
      )) {
        if (!Array.isArray(list)) continue;
        for (const message of list) {
          if (typeof message === "string" && message.trim() !== "") {
            messages.push(message);
          }
        }
      }
    }
    if (messages.length > 0) return messages.join(" ");
  }

  // No usable body: say something true about the status instead of a shrug.
  if (status === 429) {
    return "Too many updates in a short time. Slow down a bit.";
  }
  if (status === 401 || status === 403) {
    return "Your session expired. Sign in again to keep making changes.";
  }
  return `Request failed (${status}).`;
}
