/**
 * Canonical-cycle dedupe for circular-transfer-loop detection.
 *
 * The same money loop surfaces once per rotation (A→B→C→A, B→C→A→B, ...)
 * and once per direction when a reverse cycle exists. Cypher has no native
 * cycle-canonicalisation, so results are deduped app-side: every rotation of
 * a cycle maps to ONE sorted-membership key.
 */

/** Key = the cycle's member ids, sorted. Rotation- and start-invariant. */
const canonicalCycleKey = (route) => {
  const members = route.length > 1 && route[0] === route[route.length - 1]
    ? route.slice(0, -1)
    : route;
  return [...members].sort().join("|");
};

/** Keep first occurrence of each canonically-distinct cycle, preserving order. */
const dedupeCycles = (cycles, getRoute = (cycle) => cycle.accounts ?? cycle.route ?? cycle) => {
  const seen = new Set();
  const unique = [];
  for (const cycle of cycles) {
    const key = canonicalCycleKey(getRoute(cycle));
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(cycle);
  }
  return unique;
};

module.exports = { canonicalCycleKey, dedupeCycles };
