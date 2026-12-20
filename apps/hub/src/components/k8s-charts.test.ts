import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AreaChartView } from "./area-chart";
import { NodeBadges, NodeUsageCardView, StackedAreaChartView } from "./k8s-charts";

const pts = [
  { t: "2026-12-19T10:00:00Z", v: 500 },
  { t: "2026-12-19T11:00:00Z", v: 900 },
];

describe("AreaChartView reference line", () => {
  it("draws a labelled reference line when given a reference value", () => {
    const html = renderToStaticMarkup(
      createElement(AreaChartView, { points: pts, kind: "millicores", activeIndex: null, reference: 4000 }),
    );
    expect(html).toContain('data-testid="reference-line"');
  });
  it("draws none otherwise", () => {
    const html = renderToStaticMarkup(createElement(AreaChartView, { points: pts, kind: "millicores", activeIndex: null }));
    expect(html).not.toContain("reference-line");
  });
});

describe("NodeUsageCardView", () => {
  it("shows allocatable beside usage and hides absent series", () => {
    const html = renderToStaticMarkup(
      createElement(NodeUsageCardView, {
        name: "n1",
        cpu: { points: pts, allocatable: 4000 },
        mem: null,
        pods: { points: [{ t: pts[0].t, v: 12 }], capacity: 110 },
      }),
    );
    expect(html).toContain("n1");
    expect(html).toContain("CPU");
    expect(html).toContain("allocatable 4.00 cores");
    expect(html).toContain("capacity 110");
    expect(html).not.toContain("Memory");
  });
});

describe("StackedAreaChartView", () => {
  it("renders one band per layer with a legend", () => {
    const html = renderToStaticMarkup(
      createElement(StackedAreaChartView, {
        kind: "millicores",
        layers: [
          { key: "a", label: "kube-system", points: pts },
          { key: "b", label: "media", points: pts },
        ],
      }),
    );
    expect(html.match(/data-testid="stack-band"/g)).toHaveLength(2);
    expect(html).toContain("kube-system");
    expect(html).toContain("media");
  });
  it("renders an empty state for no data", () => {
    const html = renderToStaticMarkup(createElement(StackedAreaChartView, { kind: "bytes", layers: [] }));
    expect(html).toContain("No samples in this range");
  });
});

describe("NodeBadges", () => {
  it("renders a badge per condition", () => {
    const html = renderToStaticMarkup(
      createElement(NodeBadges, { conditions: { ready: true, memoryPressure: true, diskPressure: false, pidPressure: false } }),
    );
    expect(html).toContain("Ready");
    expect(html).toContain("MemoryPressure");
    expect(html).toContain("text-danger");
  });
});
