import type { ReactNode } from "react";

/**
 * Wraps a <table> in a horizontally-scrollable container so wide tables
 * scroll inside their card rather than widening the viewport on small screens.
 *
 * Apply to every <table> in the codebase.
 *
 * Optional `className` lets callers carry card-level border / bg from a
 * wrapper element they are replacing, e.g.:
 *   <ScrollTable className="border border-border bg-surface">
 *
 * Optional `stickyFirstColumn` pins the first th/td to the left edge so the
 * row label stays visible while the table scrolls horizontally.
 */
export function ScrollTable({
  children,
  className,
  stickyFirstColumn,
}: {
  children: ReactNode;
  className?: string;
  stickyFirstColumn?: boolean;
}) {
  const stickyClasses = stickyFirstColumn
    ? " [&_th:first-child]:sticky [&_th:first-child]:left-0 [&_th:first-child]:z-10 [&_th:first-child]:bg-background [&_td:first-child]:sticky [&_td:first-child]:left-0 [&_td:first-child]:z-10 [&_td:first-child]:bg-surface"
    : "";
  return (
    <div
      className={`overflow-x-auto max-w-full [-webkit-overflow-scrolling:touch]${stickyClasses}${
        className ? ` ${className}` : ""
      }`}
    >
      {children}
    </div>
  );
}
