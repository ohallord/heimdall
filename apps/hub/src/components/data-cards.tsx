import type { ReactNode } from "react";
import Link from "next/link";

export type DataCardField<T> = {
  label: string;
  value: (row: T) => ReactNode;
  /** Renders as the card heading with an optional href. */
  primary?: boolean;
  /** Renders before the heading as a status badge / dot. */
  status?: boolean;
};

type Props<T> = {
  rows: T[];
  fields: DataCardField<T>[];
  keyFn: (row: T) => string;
  /** Optional href to make the primary field a Link. */
  hrefFn?: (row: T) => string;
  emptyMessage?: ReactNode;
};

/**
 * Card list for mobile viewports (md:hidden).
 * Pair with a `<div className="hidden md:block"><ScrollTable>...</ScrollTable></div>`
 * to get cards on phone and the dense table at desktop width.
 *
 * Usage:
 *   <DataCards
 *     rows={items}
 *     keyFn={(r) => r.id}
 *     hrefFn={(r) => `/dashboard/hosts/${r.id}`}
 *     fields={[
 *       { label: "Status", value: (r) => <StatusBadge r={r} />, status: true },
 *       { label: "Host",   value: (r) => r.hostname, primary: true },
 *       { label: "CPU %",  value: (r) => r.cpu },
 *     ]}
 *   />
 */
export function DataCards<T>({
  rows,
  fields,
  keyFn,
  hrefFn,
  emptyMessage,
}: Props<T>) {
  if (rows.length === 0 && emptyMessage != null) {
    return (
      <ul className="md:hidden">
        <li className="px-4 py-6 text-sm text-muted">{emptyMessage}</li>
      </ul>
    );
  }

  const statusField = fields.find((f) => f.status);
  const primaryField = fields.find((f) => f.primary);
  const detailFields = fields.filter((f) => !f.primary && !f.status);

  return (
    <ul className="divide-y divide-border md:hidden">
      {rows.map((row) => {
        const href = hrefFn?.(row);
        const primaryContent = primaryField?.value(row);

        return (
          <li key={keyFn(row)} className="flex flex-col gap-1.5 px-4 py-3">
            <div className="flex items-start gap-2">
              {statusField ? (
                <span className="mt-0.5 shrink-0">{statusField.value(row)}</span>
              ) : null}
              <span className="min-w-0 flex-1 text-sm font-medium leading-snug [overflow-wrap:anywhere]">
                {href ? (
                  <Link href={href} className="text-signal underline">
                    {primaryContent}
                  </Link>
                ) : (
                  primaryContent
                )}
              </span>
            </div>
            {detailFields.length > 0 ? (
              <dl className="grid grid-cols-2 gap-x-4 gap-y-1 pl-0">
                {detailFields.map((f) => (
                  <div key={f.label} className="contents">
                    <dt className="font-mono text-[10px] uppercase tracking-wide text-muted">
                      {f.label}
                    </dt>
                    <dd className="font-mono text-xs [overflow-wrap:anywhere]">
                      {f.value(row)}
                    </dd>
                  </div>
                ))}
              </dl>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
