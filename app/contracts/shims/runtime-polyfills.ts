function cloneValue<T>(value: T, seen: WeakMap<object, unknown>): T {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value as object)) return seen.get(value as object) as T;
  if (value instanceof Date) return new Date(value.getTime()) as unknown as T;
  if (value instanceof RegExp) return new RegExp(value.source, value.flags) as unknown as T;
  if (value instanceof ArrayBuffer) return value.slice(0) as unknown as T;
  if (ArrayBuffer.isView(value)) {
    const copy = new Uint8Array(value.byteLength);
    copy.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    return new (value.constructor as new (buf: ArrayBuffer) => T)(copy.buffer);
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (let i = 0; i < value.length; i++) out[i] = cloneValue(value[i], seen);
    return out as unknown as T;
  }
  if (value instanceof Map) {
    const out = new Map();
    seen.set(value, out);
    for (const [k, v] of value.entries()) out.set(cloneValue(k, seen), cloneValue(v, seen));
    return out as unknown as T;
  }
  if (value instanceof Set) {
    const out = new Set();
    seen.set(value, out);
    for (const v of value.values()) out.add(cloneValue(v, seen));
    return out as unknown as T;
  }
  const out: Record<string, unknown> = {};
  seen.set(value as object, out);
  for (const key of Object.keys(value as Record<string, unknown>)) {
    out[key] = cloneValue((value as Record<string, unknown>)[key], seen);
  }
  return out as T;
}

const g = globalThis as unknown as { structuredClone?: <T>(value: T) => T };
if (typeof g.structuredClone !== "function") {
  g.structuredClone = <T>(value: T): T => cloneValue(value, new WeakMap());
}
