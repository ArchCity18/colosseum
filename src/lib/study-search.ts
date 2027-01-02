/**
 * Shared findability filter for the Stage 5 study screens (quizzes,
 * courses, textbook chapters, study groups). One behaviour everywhere:
 * case-insensitive, every word in the query must match somewhere in
 * the item's fields (so "bio cell" finds a Biology quiz about cells),
 * and an empty query returns everything in its original order.
 * Pure and dependency-free so the contract is unit-tested directly.
 */

export function normalizeStudyQuery(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

export function matchesStudyQuery(fields: readonly (string | undefined | null)[], query: string): boolean {
  const terms = normalizeStudyQuery(query);
  if (!terms.length) return true;
  const haystack = fields.filter(Boolean).join(" ").toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

export function filterStudyItems<T>(
  items: readonly T[],
  query: string,
  fields: (item: T) => readonly (string | undefined | null)[],
): T[] {
  if (!normalizeStudyQuery(query).length) return [...items];
  return items.filter((item) => matchesStudyQuery(fields(item), query));
}

/** Group items by a label, preserving first-seen group and item order. */
export function groupStudyItems<T>(items: readonly T[], label: (item: T) => string): { label: string; items: T[] }[] {
  const groups: { label: string; items: T[] }[] = [];
  const byLabel = new Map<string, T[]>();
  for (const item of items) {
    const name = label(item).trim() || "General";
    let bucket = byLabel.get(name);
    if (!bucket) {
      bucket = [];
      byLabel.set(name, bucket);
      groups.push({ label: name, items: bucket });
    }
    bucket.push(item);
  }
  return groups;
}
