/**
 * PRD §4, NIC home page feed: "If two checks in a row share no rows, record a possible gap."
 * Only a comparison between two non-empty checks counts; the first check has nothing to compare with.
 */
export function isPossibleGap(previousRefs: readonly string[] | null | undefined, currentRefs: readonly string[]): boolean {
  if (!previousRefs?.length || !currentRefs.length) return false;
  const prev = new Set(previousRefs);
  return !currentRefs.some((r) => prev.has(r));
}
