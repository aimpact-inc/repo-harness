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

/** The repository's remote README illustrations are not installed runtime files (#4930). */
export function assertReadmeImages(
  readme: string,
  repositoryUrl: string,
  files: ReadonlySet<string>,
  sourceHas: (path: string) => boolean,
): void {
  const repository = /^git\+https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\.git$/u.exec(repositoryUrl);
  if (!repository) throw new Error('[tarball-smoke] README image repository identity is unavailable');
  // An image loads from raw; a film links to the file page, which plays it.
  const remoteMain = [`https://raw.githubusercontent.com/${repository[1]}/main/`, `https://github.com/${repository[1]}/blob/main/`];
  for (const [reference] of readme.matchAll(/(?:https?:\/\/[^\s"'<>()[\]]*\/)?docs\/images\/[^\s"'<>()[\]]+/gu)) {
    const base = remoteMain.find(prefix => reference.startsWith(prefix));
    if (base !== undefined) {
      const image = reference.slice(base.length);
      if (!image.startsWith('docs/images/') || image.split('/').some(part => part === '' || part === '.' || part === '..') || !sourceHas(image)) {
        throw new Error(`[tarball-smoke] missing repository README image: ${image}`);
      }
      if (files.has(image)) throw new Error(`[tarball-smoke] unexpected packaged remote README image: ${image}`);
    } else if (!files.has(reference)) {
      throw new Error(`[tarball-smoke] missing README image: ${reference}`);
    }
  }
}
