const UTF8_ENCODER = new TextEncoder();

/**
 * The one byte-order comparator. Sorts strings by their UTF-8 bytes, so a
 * receipt, fingerprint or feedback record has one sort order in every module.
 */
export function byteCompare(left: string, right: string): number {
  const a = UTF8_ENCODER.encode(left);
  const b = UTF8_ENCODER.encode(right);
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    if (a[i]! !== b[i]!) return a[i]! < b[i]! ? -1 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}
