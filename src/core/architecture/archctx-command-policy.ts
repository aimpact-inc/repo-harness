type CommandDisposition = {
  readonly disposition: 'pass' | 'owned' | 'refused';
  readonly use?: string;
};

const passCommands = [
  'capabilities', 'init', 'sync', 'index', 'validate', 'check', 'model', 'context', 'status', 'repo', 'landscape', 'explore', 'prepare',
  'practices', 'checkpoint', 'plan', 'apply', 'hash', 'review', 'complete', 'manifest', 'doctor', 'paths', 'export',
  'resolve', 'impact', 'history', 'flows', 'state-machines', 'deps', 'constraints', 'docs', 'daemon',
] as const;

const owned = (use: string): CommandDisposition => ({ disposition: 'owned', use });
const refused = (use: string): CommandDisposition => ({ disposition: 'refused', use });

export function buildArchctxCommandDispositions(): Readonly<Record<string, CommandDisposition>> {
  return {
    ...Object.fromEntries(passCommands.map(name => [name, { disposition: 'pass' } as CommandDisposition])),
    projection: owned('rh arch projection'),
    debt: owned('rh arch debt'),
    verify: owned('rh arch verify'),
    refactor: owned('rh arch refactor'),
    recommendations: owned('rh arch refactor'),
    scan: owned('rh arch refactor'),
    decide: owned('rh arch refactor'),
    install: refused('rh install'),
    uninstall: refused('rh uninstall'),
    update: refused('rh update'),
    hooks: refused('rh install'),
    hook: refused('rh install'),
  };
}

// The legacy human-document writer is not a public RH command. Snapshot and
// verify-pr remain actual machine evidence (including retained agent contracts).
export const ARCHCTX_PROJECTION_SUBCOMMAND_DISPOSITIONS: Readonly<Record<string, CommandDisposition>> = {
  snapshot: { disposition: 'pass' },
  'verify-pr': { disposition: 'pass' },
};

export const ARCHCTX_DOCS_SUBCOMMAND_DISPOSITIONS: Readonly<Record<string, CommandDisposition>> = {
  '': { disposition: 'pass' },
  '--help': { disposition: 'pass' },
  '-h': { disposition: 'pass' },
  // Context7 library operations are not human architecture document generation.
  status: { disposition: 'pass' },
  resolve: { disposition: 'pass' },
  pin: { disposition: 'pass' },
  fetch: { disposition: 'pass' },
  purge: { disposition: 'pass' },
  anchors: { disposition: 'pass' },
  retire: { disposition: 'pass' },
};
