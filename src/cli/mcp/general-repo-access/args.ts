import { toPosixPath } from '../paths';

export function numberArg(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(Math.trunc(parsed), min), max);
}

export function booleanArg(value: unknown, fallback = false): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  }
  return fallback;
}

export function cachePaths(paths: string[] | undefined): string[] {
  const normalized = (paths && paths.length > 0 ? paths : ['.'])
    .map((path) => toPosixPath(String(path || '.')).replace(/^\.\/+/, '') || '.');
  return [...new Set(normalized)].sort((a, b) => a.localeCompare(b));
}
