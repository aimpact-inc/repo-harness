export function isDocumentationPath(path: string): boolean {
  if (path.split('/').some(part => !part || part === '.' || part === '..')) return false;
  if (path.startsWith('docs/reference-configs/')) return false;
  return path === 'README.md' || path === 'DEBUG.md'
    || (path.startsWith('examples/') && path.endsWith('.md'))
    || path === 'tasks/lessons.md'
    || (path.startsWith('references/') && path.endsWith('.md'))
    || (path.startsWith('docs/') && path.endsWith('.md'))
    // Old architecture render files are ordinary documentation, never a source-coverage authority.
    || (path.startsWith('docs/architecture/') && /\.(?:html|svg|mmd|json)$/u.test(path));
}
/** A diff of documentation paths only selects just the tests that name a changed document. */
export function documentationOnly(paths: readonly string[]): boolean {
  return paths.length > 0 && paths.every(isDocumentationPath);
}

/** Product spec (`docs/spec.md`) and architecture decision records (`docs/adr/`) stay documentation for CI selection, but hold a Medium review-tier floor. */
export function isArchitectureDecisionPath(path: string): boolean {
  if (path.split('/').some(part => !part || part === '.' || part === '..')) return false;
  return path === 'docs/spec.md' || path.startsWith('docs/adr/');
}
