import { describe, it, expect } from "vitest";
import { renderWidget, fitResponseType, pivotSeries } from "./widget-renderer";

const chartData = (html: string) => {
  const m = html.match(/data-echarts-option="([^"]*)"/);
  return JSON.parse(decodeURIComponent(m![1]!)).series[0].data;
};

describe("the view fits the rows", () => {
  const months = [{ month: "Nov 2026", emails: 338 }, { month: "Dec 2026", emails: 187 }];
  it("a stat card with several numbers shows them all as bars, not just the first", () => {
    expect(fitResponseType("stat_card", months)).toBe("bar_chart");
    expect(chartData(renderWidget({ intent: "", response_type: "stat_card", answer_text: "x", rows: months }))).toEqual([338, 187]);
  });
  it("one number stays a stat card; a long run of dates is a line; several groupings are a table", () => {
    expect(fitResponseType("stat_card", months.slice(0, 1))).toBe("stat_card");
    expect(fitResponseType("text", Array.from({ length: 30 }, (_, i) => ({ day: `2026-11-${String(i + 1).padStart(2, "0")}`, emails: i })))).toBe("line_chart");
    expect(fitResponseType("stat_card", [{ year: "2026", vendor: "Amazon", amount: 5 }, { year: "2026", vendor: "Flipkart", amount: 3 }])).toBe("bar_chart");
    expect(fitResponseType("pie_chart", [{ year: "2026", vendor: "Amazon", amount: 5 }, { year: "2025", vendor: "Amazon", amount: 3 }])).toBe("data_table");
    expect(fitResponseType("pie_chart", months)).toBe("pie_chart");   // a chosen chart is kept
  });
});

describe("two groupings become several series", () => {
  const rows = [
    { "POD name": "APP POD3", month: "Dec 2026", count: 94 }, { "POD name": "APP POD3", month: "Nov 2026", count: 49 },
    { "POD name": "AI - Embeddings", month: "Dec 2026", count: 40 }, { "POD name": "Cigna", month: "Nov 2026", count: 4 },
  ];
  it("one series per month (the smaller grouping), PODs along the axis biggest first, a gap where a pair has no count", () => {
    expect(pivotSeries(rows)).toEqual({
      x: ["APP POD3", "AI - Embeddings", "Cigna"],
      series: [{ name: "Nov 2026", data: [49, null, 4] }, { name: "Dec 2026", data: [94, 40, null] }],
    });
    const html = renderWidget({ intent: "", response_type: "line_chart", answer_text: "x", rows });
    const opt = JSON.parse(decodeURIComponent(html.match(/data-echarts-option="([^"]*)"/)![1]!));
    expect(opt.series.map((s: any) => s.name)).toEqual(["Nov 2026", "Dec 2026"]);
  });
  it("puts dates along the axis in time order when they are the bigger grouping, and gives up past 8 series each way", () => {
    const byVendor = ["Jan 2026", "Feb 2026", "Mar 2026"].flatMap((m, i) => [{ vendor: "A", month: m, n: i }, { vendor: "B", month: m, n: 1 }]);
    expect(pivotSeries(byVendor.reverse())!.x).toEqual(["Jan 2026", "Feb 2026", "Mar 2026"]);
    const wide = Array.from({ length: 9 }, (_, i) => Array.from({ length: 9 }, (_, j) => ({ a: `a${i}`, b: `b${j}`, n: 1 }))).flat();
    expect(pivotSeries(wide)).toBeNull();
    expect(fitResponseType("bar_chart", wide)).toBe("data_table");
  });
});

describe("charts plot the measured value", () => {
  it("a group named by year is the label, not the bar height", () => {
    const html = renderWidget({ intent: "", response_type: "bar_chart", answer_text: "x",
      rows: [{ year: "2022", amount: 36000 }, { year: "2023", amount: 70035 }] });
    expect(chartData(html)).toEqual([36000, 70035]);
  });
});
