/**
 * Locale-independent ordering by UTF-16 code unit, so sorted output (receipts, failure lists) is
 * identical on every machine. Deliberately not `localeCompare`.
 */
export function compareStrings(a: string, b: string): -1 | 0 | 1 {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
