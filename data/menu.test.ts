import { describe, it, expect } from "vitest";
import { menuItems, menuCategories, MENU_IMAGES } from "@/data/menu";

/**
 * Integrity checks over the REAL hardcoded catalog. The owner-edit path is
 * validated by `customItemSchema` (lib/validation.ts), but nothing guards the
 * static `data/menu.ts` array — a bad hand-edit ships silently. These two are
 * the dangerous ones:
 *   - a duplicate id silently shadows an item in the priceCart/menuStore Maps;
 *   - a `defaultSizeId` not in `availableSizes` makes every no-size order of
 *     that item throw at checkout AND mis-keys the default-base pricing rule,
 *     systematically overcharging.
 */
describe("menu data integrity", () => {
  const ids = menuItems.map((m) => m.id);
  const idSet = new Set(ids);
  const categoryIds = new Set(menuCategories.map((c) => c.id));

  it("has no duplicate item ids", () => {
    const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
    expect(dupes).toEqual([]);
  });

  it("every defaultSizeId exists in that item's availableSizes", () => {
    const offenders = menuItems
      .filter((m) => m.defaultSizeId)
      .filter(
        (m) =>
          !(m.availableSizes ?? []).some((s) => s.id === m.defaultSizeId),
      )
      .map((m) => `${m.id} -> ${m.defaultSizeId}`);
    expect(offenders).toEqual([]);
  });

  it("option ids are unique within each item (sizes / addons / flavors)", () => {
    const offenders: string[] = [];
    for (const m of menuItems) {
      for (const [kind, opts] of [
        ["size", m.availableSizes],
        ["addon", m.availableAddons],
        ["flavor", m.availableFlavors],
      ] as const) {
        const optIds = (opts ?? []).map((o) => o.id);
        const dup = optIds.filter((id, i) => optIds.indexOf(id) !== i);
        if (dup.length) offenders.push(`${m.id} ${kind}: ${dup.join(",")}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("every item's categoryId is a real category", () => {
    const offenders = menuItems
      .filter((m) => !categoryIds.has(m.categoryId))
      .map((m) => `${m.id} -> ${m.categoryId}`);
    expect(offenders).toEqual([]);
  });

  it("every MENU_IMAGES key maps to a real item id (no orphaned photos)", () => {
    const orphans = Object.keys(MENU_IMAGES).filter((k) => !idSet.has(k));
    expect(orphans).toEqual([]);
  });
});

/**
 * Owner pricing law (2026-07-24): a soup's small→Large upgrade costs $1.45,
 * EXCEPT seafood and oxtail soups where Large stays +$2.00. Encoded as a rule
 * over the whole catalog so a future hand-edit that drifts fails here.
 */
describe("soup Large-upgrade pricing law", () => {
  const SEAFOOD_OXTAIL_SOUP_IDS = new Set([
    "pho-oxtail-beef-balls",
    "tom-yum-seafood",
  ]);
  const soupCategories = new Set(["pho", "tom-yum"]);

  const smallLargeSoups = menuItems.filter(
    (m) =>
      soupCategories.has(m.categoryId) &&
      (m.availableSizes ?? []).some((s) => s.id === "small") &&
      (m.availableSizes ?? []).some((s) => s.id === "large"),
  );

  it("covers the soups it thinks it covers (guard against silent drift)", () => {
    expect(smallLargeSoups.length).toBeGreaterThanOrEqual(8);
    for (const id of SEAFOOD_OXTAIL_SOUP_IDS) {
      expect(smallLargeSoups.map((m) => m.id)).toContain(id);
    }
  });

  it("seafood/oxtail soups: Large is +$2.00", () => {
    const offenders = smallLargeSoups
      .filter((m) => SEAFOOD_OXTAIL_SOUP_IDS.has(m.id))
      .filter(
        (m) => m.availableSizes!.find((s) => s.id === "large")!.priceDelta !== 2,
      )
      .map((m) => m.id);
    expect(offenders).toEqual([]);
  });

  it("every other soup: Large is +$1.45", () => {
    const offenders = smallLargeSoups
      .filter((m) => !SEAFOOD_OXTAIL_SOUP_IDS.has(m.id))
      .filter(
        (m) =>
          m.availableSizes!.find((s) => s.id === "large")!.priceDelta !== 1.45,
      )
      .map((m) => `${m.id}: +$${m.availableSizes!.find((s) => s.id === "large")!.priceDelta}`);
    expect(offenders).toEqual([]);
  });

  it("Tom Yum Chicken: Small $15.50, Large $16.95 (the reported fix)", () => {
    const item = menuItems.find((m) => m.id === "tom-yum-chicken")!;
    const large = item.availableSizes!.find((s) => s.id === "large")!;
    expect(item.price).toBe(15.5);
    expect(item.price + large.priceDelta).toBeCloseTo(16.95, 2);
  });
});
