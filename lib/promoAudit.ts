/**
 * Capped audit log for promo-code changes, stored as one JSON document in the
 * existing `RestaurantSetting` key/value table — the same pattern (and the same
 * 200-entry cap) as the menu audit log in `lib/menuStore.ts`, so the dashboard
 * has one way of answering "who changed this, and when?".
 *
 * Read-modify-write is acceptable here for the reason `menuStore` documents:
 * these are low-frequency writes from a single owner on the staff dashboard,
 * not a contended customer path. A lost line in a log is not a lost order.
 *
 * Reads fail open (empty log, never a thrown page) and appends are
 * best-effort — an audit failure must never block the edit it was recording.
 */

import { prisma } from "./prisma";

const PROMO_AUDIT_KEY = "promoAuditLog";
const AUDIT_CAP = 200;

export type PromoAuditAction =
  | "created" // seasonal code the owner typed
  | "generated" // one-time code the generator minted
  | "edited"
  | "toggled"
  | "deleted"
  | "released" // staff release button (or the cancel path) freed a burned code
  | "release_failed" // …and the same, when there was nothing to release
  | "reclaimed" // a reopened order burned its one-time code again
  | "reopen_reclaim_failed"; // …and the same, when the code was already gone

/** One human-readable field change inside an edit: `Percent 10% → 15%`. */
export interface PromoFieldChange {
  label: string;
  from?: string;
  to?: string;
}

export interface PromoAuditEntry {
  at: string; // ISO
  action: PromoAuditAction;
  summary: string;
  /** Structured old→new pairs. Present on `edited`; absent elsewhere. */
  changes?: PromoFieldChange[];
  actor: string; // hashed dashboard-session key (never a raw token)
}

export async function getPromoAuditLog(): Promise<PromoAuditEntry[]> {
  try {
    const row = await prisma.restaurantSetting.findUnique({
      where: { key: PROMO_AUDIT_KEY },
    });
    if (!row) return [];
    const parsed = JSON.parse(row.value) as unknown;
    return Array.isArray(parsed) ? (parsed as PromoAuditEntry[]) : [];
  } catch (error) {
    // Fail open: a corrupt document or a settings-collection blip shows an
    // empty history, it does not break the promos page.
    console.error("[promoAudit] getPromoAuditLog failed:", error);
    return [];
  }
}

/**
 * Append one entry, keeping only the newest `AUDIT_CAP`. Exported (rather than
 * hidden behind the store) because the routes log things the store cannot see:
 * a release that matched no row, for one — the failure S9's cancel path has to
 * record too.
 */
export async function appendPromoAudit(
  entry: Omit<PromoAuditEntry, "at">,
): Promise<void> {
  try {
    // Read the row directly, NOT through the fail-open `getPromoAuditLog`: a
    // read that fails must skip this write (the catch below), or one database
    // blip would save `[entry]` over the whole stored history. A corrupt
    // document is different — it is already lost, so it is replaced.
    const row = await prisma.restaurantSetting.findUnique({
      where: { key: PROMO_AUDIT_KEY },
    });
    let log: PromoAuditEntry[] = [];
    if (row) {
      try {
        const parsed = JSON.parse(row.value) as unknown;
        if (Array.isArray(parsed)) log = parsed as PromoAuditEntry[];
      } catch {
        // Corrupt JSON: start a fresh log.
      }
    }
    log.push({ ...entry, at: new Date().toISOString() });
    const payload = JSON.stringify(log.slice(-AUDIT_CAP));
    await prisma.restaurantSetting.upsert({
      where: { key: PROMO_AUDIT_KEY },
      create: { key: PROMO_AUDIT_KEY, value: payload },
      update: { value: payload },
    });
  } catch (error) {
    // Best-effort: never let a logging failure block the actual change.
    console.error("[promoAudit] appendPromoAudit failed:", error);
  }
}
