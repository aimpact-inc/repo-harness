export const MAX_TAG_LENGTH = 64;
const SLUG = new RegExp(String.raw`^[\p{L}\p{N}][\p{L}\p{N}._+-]{0,${MAX_TAG_LENGTH - 1}}$`, 'u');

export function normalizeTag(value: string): string {
  const tag = value.trim().normalize('NFKC').toLowerCase();
  return SLUG.test(tag) ? tag : '';
}

/** Explicit match arguments cannot contain whitespace, including padding. */
export function isMatchTag(value: unknown): value is string {
  return typeof value === 'string' && !/\s/u.test(value) && normalizeTag(value) !== '';
}
