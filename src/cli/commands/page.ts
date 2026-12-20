import { Command, InvalidArgumentError } from 'commander';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { declareCommandEnvironment } from '../installer/command-environment';
import type {
  PageSummaryV1,
  PageWithHtmlV1,
  PublishedPageV1,
  PublishPageInputV1,
  SavedPageV1,
} from '../../effects/operator/pages';

type PageEffectsModule = typeof import('../../effects/operator/pages');
type CorePagesModule = typeof import('../../core/operator/pages');
type CardsModule = typeof import('../../core/board/cards');
type GitRunnerModule = typeof import('../../effects/git/runner');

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

async function loadRuntime(): Promise<{
  readonly pageEffects: PageEffectsModule;
  readonly core: CorePagesModule;
  readonly cards: CardsModule;
  readonly git: GitRunnerModule;
}> {
  const [pageEffects, core, cards, git] = await Promise.all([
    import('../../effects/operator/pages'),
    import('../../core/operator/pages'),
    import('../../core/board/cards'),
    import('../../effects/git/runner'),
  ]);
  return { pageEffects, core, cards, git };
}

function resolveRepoRoot(cwd: string, gitToplevel: GitRunnerModule['gitToplevel']): string {
  return realpathSync(gitToplevel(cwd) ?? cwd);
}

function readHtmlFile(path: string, cwd: string, readFile: (path: string) => string, PageErrorClass: CorePagesModule['PageError']): string {
  try {
    if (path === '-') return readFile('-');
    return readFile(resolve(cwd, path));
  } catch (error) {
    throw new PageErrorClass('page_content_unreadable', `cannot read HTML input: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function defaultReadFile(path: string): string {
  const bytes = readFileSync(path === '-' ? 0 : path);
  return bytes.toString('utf8');
}

function writeJson(stdout: (line: string) => void, value: unknown): void {
  stdout(JSON.stringify(value, null, 2));
}

function renderPageList(
  pages: readonly PageSummaryV1[],
  artifactCardForPage: CorePagesModule['artifactCardForPage'],
  renderCardText: CardsModule['renderCardText'],
): string {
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
  const page = declareCommandEnvironment(new Command('page'), 'local')
    .description('Store HTML pages locally with a CSP shell and prepare published page commits');

  page
    .command('save')
    .description('Store one new page version in .repo-harness/artifacts/ in the primary checkout')
    .argument('<name>', 'page name (one safe path segment)')
    .option('--file <path>', 'HTML file to store, or - for stdin', '-')
    .option('--title <title>', 'page title (defaults to the page name)')
    .option('--json', 'Print the page version and ArtifactCard as JSON')
    .action(async (name: string, options: SaveOptions) => {
      const runtime = await loadRuntime();
      const save = deps.save ?? runtime.pageEffects.savePage;
      const fail = (subcommand: string, error: unknown): void => {
        if (error instanceof runtime.core.PageError) {
          stderr(`rh page ${subcommand}: ${error.code}: ${error.message}`);
          process.exitCode = 1;
          return;
        }
        throw error;
      };
      try {
        const repoRoot = resolveRepoRoot(cwd, runtime.git.gitToplevel);
        const html = readHtmlFile(options.file, cwd, readFile, runtime.core.PageError);
        const result = save(repoRoot, { name, html, ...(options.title === undefined ? {} : { title: options.title }) });
        if (options.json === true) writeJson(stdout, { page: result.page, card: result.card });
        else stdout(runtime.cards.renderCardText(result.card));
      } catch (error) {
        fail('save', error);
      }
    });

  page
    .command('list')
    .description('List stored pages and their versions')
    .option('--json', 'Print pages and versions as JSON')
    .action(async (options: ListOptions) => {
      const runtime = await loadRuntime();
      const list = deps.list ?? runtime.pageEffects.listPages;
      const fail = (subcommand: string, error: unknown): void => {
        if (error instanceof runtime.core.PageError) {
          stderr(`rh page ${subcommand}: ${error.code}: ${error.message}`);
          process.exitCode = 1;
          return;
        }
        throw error;
      };
      try {
        const repoRoot = resolveRepoRoot(cwd, runtime.git.gitToplevel);
        const pages = list(repoRoot);
        if (options.json === true) writeJson(stdout, { pages });
        else stdout(renderPageList(pages, runtime.core.artifactCardForPage, runtime.cards.renderCardText));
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
    .action(async (name: string, options: { version?: number; json?: boolean }) => {
      const runtime = await loadRuntime();
      const read = deps.read ?? runtime.pageEffects.readPageVersion;
      const fail = (subcommand: string, error: unknown): void => {
        if (error instanceof runtime.core.PageError) {
          stderr(`rh page ${subcommand}: ${error.code}: ${error.message}`);
          process.exitCode = 1;
          return;
        }
        throw error;
      };
      try {
        const repoRoot = resolveRepoRoot(cwd, runtime.git.gitToplevel);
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
    .action(async (name: string, options: PublishOptions) => {
      const runtime = await loadRuntime();
      const publish = deps.publish ?? runtime.pageEffects.publishPage;
      const fail = (subcommand: string, error: unknown): void => {
        if (error instanceof runtime.core.PageError) {
          stderr(`rh page ${subcommand}: ${error.code}: ${error.message}`);
          process.exitCode = 1;
          return;
        }
        throw error;
      };
      try {
        const repoRoot = resolveRepoRoot(cwd, runtime.git.gitToplevel);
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
