/** The status line, the headers in lower case, and the body of what `gh api --include` prints. */
export function parseIncluded(stdout: string): { readonly status: number | null; readonly headers: ReadonlyMap<string, string>; readonly body: string } {
  const head = /^HTTP\/[\d.]+ (\d{3})[^\n]*\n/u.exec(stdout);
  if (head === null) return { status: null, headers: new Map(), body: stdout };
  const end = /\r?\n\r?\n/u.exec(stdout);
  const headers = stdout.slice(head[0].length, end?.index ?? stdout.length).split(/\r?\n/u).flatMap((line): [string, string][] => {
    const at = line.indexOf(':');
    return at < 1 ? [] : [[line.slice(0, at).toLowerCase(), line.slice(at + 1).trim()]];
  });
  return { status: Number(head[1]), headers: new Map(headers), body: end === null ? '' : stdout.slice(end.index + end[0].length) };
}
