/**
 * Virtual interface patterns used by both overview-cards and the OTel metric filter.
 * Update here when new container runtimes introduce new virtual interface prefixes.
 */

/** Exact interface names that are always virtual (loopback, etc.). */
export const VIRTUAL_IFACE_EXACT = new Set(["lo"]);

/** Prefixes: an interface starting with any of these is virtual. */
export const VIRTUAL_IFACE_PREFIXES: readonly string[] = [
  "veth",
  "docker",
  "br-",
  "cni",
  "cali",
  "flannel",
  "lxc",
  "virbr",
  "tun",
];

/** Returns true when `name` matches the static virtual-interface deny list. */
export function isVirtualInterface(name: string): boolean {
  if (VIRTUAL_IFACE_EXACT.has(name)) return true;
  return VIRTUAL_IFACE_PREFIXES.some((p) => name.startsWith(p));
}

/** Returns true when `name` looks like a physical network interface. */
export function isPhysicalInterface(name: string): boolean {
  return !isVirtualInterface(name);
}

/**
 * Generic helper: return true when `name` is in `exact` or starts with any `prefix`.
 * Used by configurable filters (e.g. the OTel metric filter) so they share the same
 * matching logic as the static list above, without the behaviour depending on this list.
 */
export function matchesDenyLists(
  name: string,
  exact: readonly string[],
  prefixes: readonly string[],
): boolean {
  if (exact.includes(name)) return true;
  return prefixes.some((p) => name.startsWith(p));
}
