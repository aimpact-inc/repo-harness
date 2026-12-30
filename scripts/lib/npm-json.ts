export interface NpmPackEntry {
  readonly filename: string;
  readonly integrity: string;
  readonly shasum?: string;
  readonly files?: readonly { readonly path: string }[];
}

/** `npm pack --json` prints an array up to npm 11 and an object keyed by package name from npm 12. */
export function npmPackEntry(output: unknown, name: string): NpmPackEntry {
  const entries = Array.isArray(output) ? output
    : output !== null && typeof output === 'object' && Object.keys(output).length === 1 && name in output ? [(output as Record<string, unknown>)[name]]
    : [];
  const entry = entries.length === 1 ? entries[0] as Partial<NpmPackEntry> | null : null;
  if (typeof entry?.filename !== 'string' || typeof entry.integrity !== 'string' || entry.filename === '' || entry.integrity === '') {
    throw new Error(`npm pack --json for ${name} did not return one entry with filename and integrity`);
  }
  return entry as NpmPackEntry;
}

/** `npm view <spec> <fields> --json` prints an object up to npm 11 and an array of one object from npm 12. */
export function npmViewObject(output: unknown): Record<string, unknown> {
  const entries = Array.isArray(output) ? output : [output];
  if (entries.length !== 1 || entries[0] === null || typeof entries[0] !== 'object') {
    throw new Error('npm view --json did not return one object');
  }
  return entries[0] as Record<string, unknown>;
}
