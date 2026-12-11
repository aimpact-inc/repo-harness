/** Node's `path.win32.isAbsolute`: the desktop app serves POSIX and Windows hosts, and win32 also accepts a leading `/`. */
export function isAbsolute(path: string): boolean {
  return /^(?:[\\/]|[A-Za-z]:[\\/])/.test(path);
}
