// F3: independent integer-cents fuzz of computeCartTotals (promo money law).
// The reference below is its own integer arithmetic, NOT an import of the helper.
import { describe, expect, it } from "vitest";
import { computeCartTotals } from "./pricing";

const RATE_PERCENT = 13; // TAX_RATE 0.13, as whole percent
const ceilDiv = (a: number, b: number) => Math.floor((a + b - 1) / b); // a,b positive ints

describe("F3 computeCartTotals vs integer-cents reference", () => {
  it("every subtotal $0.01-$500.00 x every percent 1-100 (law: discount rounds UP, tax on discounted base)", () => {
    const mismatches: string[] = [];
    let cases = 0;
    for (let subC = 1; subC <= 50_000; subC++) {
      for (let pct = 1; pct <= 100; pct++) {
        cases++;
        const discC = ceilDiv(subC * pct, 100);
        const baseC = subC - discC;
        const taxC = ceilDiv(baseC * RATE_PERCENT, 100);
        const totC = baseC + taxC;
        const got = computeCartTotals([{ unitPrice: subC / 100, quantity: 1 }], 0.13, pct);
        const gc = {
          s: Math.round(got.subtotal * 100),
          d: Math.round(got.discount * 100),
          t: Math.round(got.tax * 100),
          o: Math.round(got.total * 100),
        };
        const onGrid = [got.subtotal, got.discount, got.tax, got.total].every((x) => Math.round(x * 100) / 100 === x);
        const bad =
          gc.s !== subC || gc.d !== discC || gc.t !== taxC || gc.o !== totC ||
          got.discount > got.subtotal || got.total < 0 || !onGrid ||
          (pct === 100 && got.total !== 0);
        if (bad && mismatches.length < 20) {
          mismatches.push(`sub=${subC / 100} pct=${pct} want d=${discC} t=${taxC} o=${totC} got ${JSON.stringify(got)}`);
        }
      }
    }
    expect(cases).toBe(5_000_000);
    expect(mismatches, mismatches.join("\n")).toEqual([]);
  }, 300_000);

  it("multi-line carts: sum of lines x quantity (unit prices in cents, qty 1-25) at 1/10/15/100 percent", () => {
    const bad: string[] = [];
    for (let unitC = 1; unitC <= 3000; unitC += 7) {
      for (let qty = 1; qty <= 25; qty++) {
        for (const pct of [1, 10, 15, 100]) {
          const subC = unitC * qty;
          const discC = ceilDiv(subC * pct, 100);
          const baseC = subC - discC;
          const totC = baseC + ceilDiv(baseC * 13, 100);
          const got = computeCartTotals([{ unitPrice: unitC / 100, quantity: qty }], 0.13, pct);
          if (Math.round(got.total * 100) !== totC && bad.length < 20) bad.push(`unit=${unitC} qty=${qty} pct=${pct} want ${totC} got ${got.total}`);
        }
      }
    }
    expect(bad, bad.join("\n")).toEqual([]);
  });
});
