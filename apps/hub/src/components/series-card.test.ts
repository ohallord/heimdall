import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SeriesCardView } from "./series-card";

const series = [
  { key: "net_rx:eth0", label: "eth0 rx", points: [{ t: "2026-12-19T10:00:00Z", v: 100 }, { t: "2026-12-19T11:00:00Z", v: 300 }] },
  { key: "net_tx:eth0", label: "eth0 tx", points: [] },
];

describe("SeriesCardView", () => {
  it("renders one chart per series with a label, and an empty state for a series with no points", () => {
    const html = renderToStaticMarkup(createElement(SeriesCardView, { title: "Network", kind: "rate", series }));
    expect(html).toContain("Network");
    expect(html).toContain("eth0 rx");
    expect(html).toContain("eth0 tx");
    expect(html).toContain('data-testid="area-path"');
    expect(html).toContain("No samples in this range");
  });
  it("renders nothing when there are no series", () => {
    const html = renderToStaticMarkup(createElement(SeriesCardView, { title: "Network", kind: "rate", series: [] }));
    expect(html).toBe("");
  });
});
