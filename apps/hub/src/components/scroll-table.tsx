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
 * Sticky first column: add
 *   [&_td:first-child]:sticky [&_td:first-child]:left-0 [&_th:first-child]:sticky [&_th:first-child]:left-0
 * on the ScrollTable element when you need it.
 */
export function ScrollTable({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`overflow-x-auto max-w-full [-webkit-overflow-scrolling:touch]${
        className ? ` ${className}` : ""
      }`}
    >
      {children}
    </div>
  );
}
