import { describe, it, expect } from "vitest";
import { accumulate, aggregateReducer, pickValue, formatYYYYMMDD, type PartialAgg } from "./tools";
import type { Plan } from "./prompts";

function makePlan(measure: Plan["measure"]): Plan {
  return {
    about_replies: false,
    mailbox_stats: false,
    fits_aggregation: true,
    task_summary: "test",
    search_query: "test",
    keyword: "",
    restrict_to_keyword: false,
    search_terms: [],
    value_hints: [],
    filters: {},
    reduce_keys: [{ key: "toll plaza name", type: "PLACE" }],
    measure,
    chart_type: "pie_chart",
  };
}

describe("accumulate", () => {
  it("tracks count/sum/max/min across repeated calls to the same key", () => {
    const target: Record<string, PartialAgg> = {};
    for (const v of [65, 40, 100]) accumulate(target, "Lakeside Plaza", v);
    expect(target["Lakeside Plaza"]).toEqual({ count: 3, sum: 205, max: 100, min: 40 });
  });

  it("keeps separate keys independent", () => {
    const target: Record<string, PartialAgg> = {};
    accumulate(target, "A", 10);
    accumulate(target, "B", 20);
    expect(target["A"]).toEqual({ count: 1, sum: 10, max: 10, min: 10 });
    expect(target["B"]).toEqual({ count: 1, sum: 20, max: 20, min: 20 });
  });
});

describe("aggregateReducer", () => {
  it("adds count/sum and takes max/min when merging two batches for the same key", () => {
    const left: Record<string, PartialAgg> = { A: { count: 2, sum: 100, max: 65, min: 35 } };
    const right: Record<string, PartialAgg> = { A: { count: 1, sum: 100, max: 100, min: 100 } };
    const merged = aggregateReducer(left, right);
    expect(merged["A"]).toEqual({ count: 3, sum: 200, max: 100, min: 35 });
  });

  it("passes through a key that only exists on one side", () => {
    const left: Record<string, PartialAgg> = { A: { count: 1, sum: 10, max: 10, min: 10 } };
    const right: Record<string, PartialAgg> = { B: { count: 1, sum: 20, max: 20, min: 20 } };
    const merged = aggregateReducer(left, right);
    expect(merged["A"]).toEqual({ count: 1, sum: 10, max: 10, min: 10 });
    expect(merged["B"]).toEqual({ count: 1, sum: 20, max: 20, min: 20 });
  });
});

describe("pickValue", () => {
  const agg: PartialAgg = { count: 3, sum: 205, max: 100, min: 40 };

  it("returns count for a count measure", () => {
    expect(pickValue(agg, makePlan("count"))).toBe(3);
  });
  it("returns sum for op=sum", () => {
    expect(pickValue(agg, makePlan({ op: "sum", sum: "amount", sum_type: "AMOUNT" }))).toBe(205);
  });
  it("returns sum/count for op=mean", () => {
    expect(pickValue(agg, makePlan({ op: "mean", sum: "amount", sum_type: "AMOUNT" }))).toBeCloseTo(205 / 3);
  });
  it("returns max for op=highest", () => {
    expect(pickValue(agg, makePlan({ op: "highest", sum: "amount", sum_type: "AMOUNT" }))).toBe(100);
  });
  it("returns min for op=lowest", () => {
    expect(pickValue(agg, makePlan({ op: "lowest", sum: "amount", sum_type: "AMOUNT" }))).toBe(40);
  });

  it("returns highest/lowest correctly for YYYYMMDD-shaped DATE values", () => {
    const dateAgg: PartialAgg = { count: 3, sum: 0, max: 20250517, min: 20240103 };
    expect(pickValue(dateAgg, makePlan({ op: "highest", sum: "visit date", sum_type: "DATE" }))).toBe(20250517);
    expect(pickValue(dateAgg, makePlan({ op: "lowest", sum: "visit date", sum_type: "DATE" }))).toBe(20240103);
  });
});

describe("formatYYYYMMDD", () => {
  it("formats a valid YYYYMMDD integer as a readable date", () => {
    expect(formatYYYYMMDD(20250517)).toBe("17 May 2025");
    expect(formatYYYYMMDD(20240103)).toBe("3 Jan 2024");
  });

  it("falls back to the raw value for anything not shaped like YYYYMMDD", () => {
    expect(formatYYYYMMDD(2025)).toBe("2025");
    expect(formatYYYYMMDD(20251399)).toBe("20251399"); // invalid month
  });
});

describe("accumulate + pickValue with DATE values end-to-end", () => {
  it("tracks the most recent date across repeated calls via Math.max on YYYYMMDD ints", () => {
    const target: Record<string, PartialAgg> = {};
    for (const v of [20240815, 20250517, 20241203]) accumulate(target, "Amazon", v);
    const plan = makePlan({ op: "highest", sum: "order date", sum_type: "DATE" });
    expect(pickValue(target["Amazon"], plan)).toBe(20250517);
    expect(formatYYYYMMDD(pickValue(target["Amazon"], plan))).toBe("17 May 2025");
  });
});
