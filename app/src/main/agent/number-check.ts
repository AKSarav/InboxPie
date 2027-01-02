/**
 * Keeps the model from stating numbers nobody computed. Every number an answer states must come from somewhere:
 * the table code computed, a tool's output, the question itself. A number that matches none of them was made up
 * (or worked out in the model's head, which is the same risk) — the caller then asks again or writes the text in code.
 *
 * Numbers are compared as values, not strings: "1,25,000", "125000", "₹1.25 lakh", "125k" are the same number. A
 * value shown rounded ("157.0k", "about 6,949") matches within half a unit of its last digit.
 */

const MULTIPLIER: Record<string, number> = {
  k: 1e3, thousand: 1e3, lakh: 1e5, lakhs: 1e5, lac: 1e5, lacs: 1e5, l: 1e5,
  m: 1e6, mn: 1e6, million: 1e6, cr: 1e7, crore: 1e7, crores: 1e7, b: 1e9, bn: 1e9, billion: 1e9,
};

export interface StatedNumber { text: string; value: number; tolerance: number }

/**
 * Every number written in `text`, with its value and how much rounding its written form allows. `bothWays` also reads
 * a comma-joined run as separate values: "795,670,630" is a thousands-separated number in prose but a list in JSON,
 * and for the sources an answer is checked against, either reading may be the right one.
 */
export function numbersIn(text: string, bothWays = false): StatedNumber[] {
  const out: StatedNumber[] = [];
  const re = /(?<![\p{L}\p{N}.])(\d[\d,]*(?:\.\d+)?)(?:\s?(k|thousand|lakhs?|lacs?|l|mn|m|million|crores?|cr|bn|b|billion)(?![\p{L}]))?/giu;
  for (const m of text.matchAll(re)) {
    const raw = m[1]!.replace(/,+$/, "");
    const mult = m[2] ? MULTIPLIER[m[2].toLowerCase()] ?? 1 : 1;
    // A comma groups digits only in the shape thousands separators have ("1,325", "1,25,000"); otherwise it separates
    // values, as in a list ("1325,780,670").
    const grouped = /^\d{1,3}(,\d{2,3})+(\.\d+)?$/.test(raw);
    const parts = !raw.includes(",") || (grouped && !bothWays) ? [raw.replace(/,/g, "")] : raw.split(",");
    if (grouped && bothWays) out.push({ text: raw, value: Number(raw.replace(/,/g, "")) * mult, tolerance: 0 });
    parts.forEach((digits, i) => {
      if (!/^\d+(\.\d+)?$/.test(digits)) return;
      const k = i === parts.length - 1 ? mult : 1;   // "3,4 lakh" — the unit belongs to the last value only
      const decimals = digits.includes(".") ? digits.split(".")[1]!.length : 0;
      out.push({ text: parts.length === 1 ? m[0] : digits, value: Number(digits) * k, tolerance: (0.5 * 10 ** -decimals) * k });
    });
  }
  return out;
}

/** The numbers in `text` that match none of `allowed` (also read as text, so a key like "Sep 2026" allows 2026). */
export function unsupportedNumbers(text: string, allowed: Array<number | string>): string[] {
  const values = new Set<number>();
  for (const a of allowed) {
    if (typeof a === "number") { if (Number.isFinite(a)) values.add(a); }
    else for (const n of numbersIn(a, true)) values.add(n.value);
  }
  const ok = (n: StatedNumber) => {
    for (const v of values) if (Math.abs(n.value - v) <= n.tolerance + 1e-9) return true;
    return false;
  };
  return [...new Set(numbersIn(text).filter((n) => !ok(n)).map((n) => n.text.trim()))];
}
