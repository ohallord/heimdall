export const OVERVIEW_RANGE_IDS = ["1h", "6h", "24h", "7d", "30d"] as const;
export type OverviewRangeId = (typeof OVERVIEW_RANGE_IDS)[number];
