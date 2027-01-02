import { describe, it, expect, vi } from "vitest";

vi.mock("electron", () => ({ app: { isPackaged: true } }));

import { numbersIn, unsupportedNumbers } from "./number-check";

describe("numbersIn", () => {
  it("reads numbers as values whatever their written form", () => {
    expect(numbersIn("₹1,25,000 and 125000 and 1.25 lakh and 125k").map((n) => n.value)).toEqual([125000, 125000, 125000, 125000]);
    expect(numbersIn("6,949.20 on 22 Sep 2026").map((n) => n.value)).toEqual([6949.2, 22, 2026]);
    expect(numbersIn("version v2 and id A1B2").map((n) => n.value)).toEqual([]);   // digits inside words aren't amounts
    expect(numbersIn('"data":[1325,780,670]').map((n) => n.value)).toEqual([1325, 780, 670]);   // a list, not 1325780670
    expect(numbersIn("12,34,567 and 1,325").map((n) => n.value)).toEqual([1234567, 1325]);
  });
});

describe("unsupportedNumbers", () => {
  const table = { "Sep 2026": 6949.2, "Aug 2026": 29, "ETMONEY": 157000 };
  const allowed = [...Object.keys(table), ...Object.values(table), 24];

  it("accepts every number taken from the table, its keys and the facts, in any written form", () => {
    expect(unsupportedNumbers("24 emails; largest 6,949.20 in Sep 2026, then 29 in Aug 2026. ETMONEY: ₹1.57 lakh (157k).", allowed)).toEqual([]);
    expect(unsupportedNumbers("about 6,949 in total", allowed)).toEqual([]);   // shown rounded to its last digit
  });

  it("names the numbers nobody computed — a sum done in the model's head, a made-up count", () => {
    expect(unsupportedNumbers("ETMONEY and Sep 2026 together come to 163,949.20 across 25 emails", allowed)).toEqual(["163,949.20", "25"]);
    expect(unsupportedNumbers("roughly 7,000", allowed)).toEqual(["7,000"]);   // rounding beyond what was written is not a match
    // A tool's JSON list of 3-digit values checks prose that names them — and a real thousands number in the source too.
    expect(unsupportedNumbers("highest at 795, then 670", ['{"data":[795,670,630]}'])).toEqual([]);
    expect(unsupportedNumbers("total 1,325", ["Total: 1,325"])).toEqual([]);
  });
});
