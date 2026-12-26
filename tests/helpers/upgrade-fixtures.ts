import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { renderGlobalRulesBlock, type ReportingLanguage } from '../../src/cli/installer/global-context';
import { hashManagedTree, OWNER_MARKER } from '../../src/effects/managed-tree';
import release from '../fixtures/upgrade-v0.38.0-project.json';

/** Path to bytes of each file that `rh init` of v0.38.0 wrote in an empty repository. */
export const RELEASED_PROJECT: Readonly<Record<string, string>> = release.files;

/** Write `files` below `root`. */
export function writeTree(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, bytes] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), bytes);
  }
}

/** A skill copy of an older release, with the owner marker that the installer writes. */
export function writeOlderSkill(path: string): void {
  writeTree(path, { 'SKILL.md': '# Older release\n', 'references/guide.md': '# Older guide\n' });
  writeFileSync(join(path, OWNER_MARKER), `${JSON.stringify({ owner: 'repo-harness', surface: 'command-facade', content_hash: hashManagedTree(path) })}\n`);
}

/** The rules block that v0.41.0 wrote in a host rules file. */
export function releasedRulesBlock(language: ReportingLanguage = { preset: 'en', instruction: 'Use English to report to user.' }): string {
  const root = mkdtempSync(join(tmpdir(), 'released-rules-'));
  try {
    const template = readFileSync(join(import.meta.dir, '../fixtures/global-rules/released-v0.41.0-template.md'), 'utf8');
    writeTree(root, { 'assets/reference-configs/global-working-rules.md': template });
    return renderGlobalRulesBlock(root, language).replace(
      "sync overwrites edits inside the markers.", "sync keeps an edited block unchanged.",
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
}
