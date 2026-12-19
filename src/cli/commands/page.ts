import { Command, InvalidArgumentError } from 'commander';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { declareCommandEnvironment } from '../installer/command-environment';
import { gitToplevel } from '../../effects/git/runner';
import {
  listPages,
  publishPage,
  readPageVersion,
  savePage,
  type PublishedPageV1,
  type PageSummaryV1,
  type PageWithHtmlV1,
  type PublishPageInputV1,
  type SavedPageV1,
} from '../../effects/operator/pages';
import { PageError, artifactCardForPage } from '../../core/operator/pages';
import { renderCardText } from '../../core/board/cards';

export interface PageCommandDeps {
  readonly cwd?: string;
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
  readonly readFile?: (path: string) => string;
  readonly save?: (repoRoot: string, input: { name: string; html: string; title?: string }) => SavedPageV1;
  readonly list?: (repoRoot: string) => readonly PageSummaryV1[];
  readonly read?: (repoRoot: string, name: string, version?: number) => PageWithHtmlV1;
  readonly publish?: (repoRoot: string, input: PublishPageInputV1) => PublishedPageV1;
}

interface SaveOptions {
  readonly file: string;
  readonly title?: string;
  readonly json?: boolean;
}

interface ListOptions {
  readonly json?: boolean;
}

interface PublishOptions {
  readonly version?: number;
  readonly branch?: string;
  readonly base?: string;
  readonly owner?: string;
  readonly json?: boolean;
}

function parseVersion(value: string): number {
  if (!/^[1-9][0-9]*$/u.test(value)) throw new InvalidArgumentError('version must be a positive integer');
  return Number(value);
}

function resolveRepoRoot(cwd: string): string {
  return realpathSync(gitToplevel(cwd) ?? cwd);
}

function readHtmlFile(path: string, cwd: string, readFile: (path: string) => string): string {
  try {
    if (path === '-') return readFile('-');
    return readFile(resolve(cwd, path));
  } catch (error) {
    throw new PageError('page_content_unreadable', `cannot read HTML input: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function defaultReadFile(path: string): string {
  const bytes = readFileSync(path === '-' ? 0 : path);
  return bytes.toString('utf8');
}

function writeJson(stdout: (line: string) => void, value: unknown): void {
  stdout(JSON.stringify(value, null, 2));
}

function renderPageList(pages: readonly PageSummaryV1[]): string {
  if (pages.length === 0) return 'No stored pages.';
  return pages.map(page => {
    const lines = [renderCardText(artifactCardForPage(page.latest))];
    if (page.versions.length > 1) {
      lines.push(`Versions: ${page.versions.map(version => version.version).join(', ')}`);
    }
    return lines.join('\n');
  }).join('\n\n');
}

function renderPublish(result: PublishedPageV1): string {
  const ownership = result.ownership === null
    ? 'none'
    : `${result.ownership.owner_id} (${result.ownership.node_path})`;
  return [
    `Page: ${result.page.name} v${result.page.version}`,
    `Branch: ${result.branch}`,
    `Commit: ${result.commit}`,
    `Path: ${result.path}`,
    `Path ownership: ${ownership}`,
    'Next: push the branch and open a pull request.',
  ].join('\n');
}

export function buildPageCommand(deps: PageCommandDeps = {}): Command {
  const cwd = deps.cwd ?? process.cwd();
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));
  const readFile = deps.readFile ?? defaultReadFile;
  const save = deps.save ?? savePage;
  const list = deps.list ?? listPages;
  const read = deps.read ?? readPageVersion;
  const publish = deps.publish ?? publishPage;
  const fail = (subcommand: string, error: unknown): void => {
    if (error instanceof PageError) {
      stderr(`rh page ${subcommand}: ${error.code}: ${error.message}`);
      process.exitCode = 1;
      return;
    }
    throw error;
  };
  const page = declareCommandEnvironment(new Command('page'), 'local')
    .description('Store HTML pages locally with a CSP shell and prepare published page commits');

  page
    .command('save')
    .description('Store one new page version in .repo-harness/artifacts/ in the primary checkout')
    .argument('<name>', 'page name (one safe path segment)')
    .option('--file <path>', 'HTML file to store, or - for stdin', '-')
    .option('--title <title>', 'page title (defaults to the page name)')
    .option('--json', 'Print the page version and ArtifactCard as JSON')
    .action((name: string, options: SaveOptions) => {
      try {
        const repoRoot = resolveRepoRoot(cwd);
        const html = readHtmlFile(options.file, cwd, readFile);
        const result = save(repoRoot, { name, html, ...(options.title === undefined ? {} : { title: options.title }) });
        if (options.json === true) writeJson(stdout, { page: result.page, card: result.card });
        else stdout(renderCardText(result.card));
      } catch (error) {
        fail('save', error);
      }
    });

  page
    .command('list')
    .description('List stored pages and their versions')
    .option('--json', 'Print pages and versions as JSON')
    .action((options: ListOptions) => {
      try {
        const repoRoot = resolveRepoRoot(cwd);
        const pages = list(repoRoot);
        if (options.json === true) writeJson(stdout, { pages });
        else stdout(renderPageList(pages));
      } catch (error) {
        fail('list', error);
      }
    });

  page
    .command('show')
    .description('Print one stored page version')
    .argument('<name>', 'page name')
    .option('--version <number>', 'page version (defaults to the latest)', parseVersion)
    .option('--json', 'Print the page version and ArtifactCard as JSON')
    .action((name: string, options: { version?: number; json?: boolean }) => {
      try {
        const repoRoot = resolveRepoRoot(cwd);
        const stored = read(repoRoot, name, options.version);
        if (options.json === true) writeJson(stdout, { page: stored.page, card: stored.card });
        else stdout(stored.html);
      } catch (error) {
        fail('show', error);
      }
    });

  page
    .command('publish')
    .description('Prepare a local branch and commit for docs/artifacts/ with path ownership; never pushes or opens a PR')
    .argument('<name>', 'page name')
    .option('--version <number>', 'page version (defaults to the latest)', parseVersion)
    .option('--branch <branch>', 'new local branch name (defaults to artifacts/<name>-v<version>)')
    .option('--base <ref>', 'base commit (defaults to refs/remotes/origin/HEAD)')
    .option('--owner <node-id>', 'architecture node that owns docs/artifacts/**')
    .option('--json', 'Print the published commit as JSON')
    .action((name: string, options: PublishOptions) => {
      try {
        const repoRoot = resolveRepoRoot(cwd);
        const result = publish(repoRoot, {
          name,
          ...(options.version === undefined ? {} : { version: options.version }),
          ...(options.branch === undefined ? {} : { branch: options.branch }),
          ...(options.base === undefined ? {} : { base: options.base }),
          ...(options.owner === undefined ? {} : { owner: options.owner }),
        });
        if (options.json === true) writeJson(stdout, result);
        else stdout(renderPublish(result));
      } catch (error) {
        fail('publish', error);
      }
    });

  return page;
}
