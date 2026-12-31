import { Command, InvalidArgumentError } from 'commander';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { declareCommandEnvironment } from '../installer/command-environment';
import type { PageSummaryV1, PublishedPageV1 } from '../../effects/operator/pages';

type PageEffectsModule = typeof import('../../effects/operator/pages');
type CorePagesModule = typeof import('../../core/operator/pages');
type CardsModule = typeof import('../../core/board/cards');
type GitRunnerModule = typeof import('../../effects/git/runner');

export interface PageCommandDeps {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
  readonly readFile?: (path: string) => string;
}

interface SaveOptions {
  readonly file: string;
  readonly claudeArtifactResult?: boolean;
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

function isLocalHtmlPath(path: string): boolean {
  return extname(path).toLowerCase() === '.html' && !/^(?:[a-z][a-z\d+.-]*:\/\/|[\\/]{2})|[\0]|[\\/]$/iu.test(path);
}

function readPageInput(options: SaveOptions, cwd: string, readFile: PageCommandDeps['readFile'], core: CorePagesModule) {
  const file = options.file === '-' ? '-' : resolve(cwd, options.file);
  const read = readFile ?? ((path: string) => defaultReadFile(path, options.claudeArtifactResult));
  try {
    if (!options.claudeArtifactResult) return { html: read(file) };
    if (!isLocalHtmlPath(options.file)) {
      throw new core.PageError('page_artifact_invalid', '--claude-artifact-result requires --file <local.html>');
    }
    if (!readFile && process.stdin.isTTY) {
      throw new core.PageError('page_artifact_invalid', 'provide Claude Artifact stream-json on stdin');
    }
    const source = core.parseClaudeArtifactFrames(read('-'), path => isLocalHtmlPath(path) && resolve(cwd, path) === file);
    const stat = lstatSync(file);
    if (!stat.isFile()) throw new core.PageError('page_content_unreadable', 'select a regular HTML file');
    if (stat.size > core.PAGE_MAX_BYTES) throw new core.PageError('page_content_too_large', 'HTML input exceeds the page size bound');
    const html = read(file);
    if (!html.trim() || html.includes('\0')) throw new core.PageError('page_content_unreadable', 'expected a nonempty HTML file');
    return { html, claude_artifact: source };
  } catch (error) {
    if (error instanceof core.PageError) throw error;
    throw new core.PageError('page_content_unreadable', 'cannot read page input');
  }
}

function defaultReadFile(path: string, strict = false): string {
  const bytes = readFileSync(path === '-' ? 0 : path);
  return strict ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) : bytes.toString('utf8');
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
    `Pull request: ${result.pr_url}`,
  ].join('\n');
}

export function buildPageCommand(deps: PageCommandDeps = {}): Command {
  const cwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const writeHtml = deps.stdout ?? ((html: string) => process.stdout.write(html));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));
  const page = declareCommandEnvironment(new Command('page'), 'local')
    .description('Store HTML pages locally with a CSP shell and publish them through pull requests');

  async function run(subcommand: string, action: (runtime: Awaited<ReturnType<typeof loadRuntime>>, repoRoot: string) => void): Promise<void> {
    const runtime = await loadRuntime();
    try {
      action(runtime, resolveRepoRoot(cwd, runtime.git.gitToplevel));
    } catch (error) {
      if (error instanceof runtime.core.PageError) stderr(`rh page ${subcommand}: ${error.code}: ${error.message}`);
      else if (subcommand === 'save') stderr('rh page save: page_store_invalid: cannot save the page');
      else throw error;
      process.exitCode = 1;
    }
  }

  page
    .command('save')
    .description('Store one new page version in ~/.repo-harness/repos/<key>/artifacts/')
    .argument('<name>', 'page name (one safe path segment)')
    .option('--file <path>', 'HTML file to store, or - for stdin', '-')
    .option('--claude-artifact-result', 'Read native Claude stream-json on stdin and save the final Artifact metadata with --file <local.html>')
    .option('--title <title>', 'page title (defaults to the page name)')
    .option('--json', 'Print the page version and ArtifactCard as JSON')
    .action((name: string, options: SaveOptions) => run('save', (runtime, repoRoot) => {
      const input = readPageInput(options, cwd, deps.readFile, runtime.core);
      const result = runtime.pageEffects.savePage(env, repoRoot, { name, ...input, ...(options.title === undefined ? {} : { title: options.title }) });
      if (options.json === true) writeJson(stdout, { page: result.page, card: result.card });
      else stdout(runtime.cards.renderCardText(result.card));
    }));

  page
    .command('list')
    .description('List stored pages and their versions')
    .option('--json', 'Print pages and versions as JSON')
    .action((options: ListOptions) => run('list', (runtime, repoRoot) => {
      const pages = runtime.pageEffects.listPages(runtime.pageEffects.openPageStore(env, repoRoot));
      if (options.json === true) writeJson(stdout, { pages });
      else stdout(renderPageList(pages, runtime.core.artifactCardForPage, runtime.cards.renderCardText));
    }));

  page
    .command('show')
    .description('Print one stored page version')
    .argument('<name>', 'page name')
    .option('--version <number>', 'page version (defaults to the latest)', parseVersion)
    .option('--json', 'Print the page version and ArtifactCard as JSON')
    .action((name: string, options: { version?: number; json?: boolean }) => run('show', (runtime, repoRoot) => {
      const stored = runtime.pageEffects.readPageVersion(runtime.pageEffects.openPageStore(env, repoRoot), name, options.version);
      if (options.json === true) writeJson(stdout, { page: stored.page, card: stored.card });
      else writeHtml(stored.html);
    }));

  page
    .command('publish')
    .description('Push a new branch to origin and open a GitHub pull request for docs/artifacts/ with path ownership')
    .argument('<name>', 'page name')
    .option('--version <number>', 'page version (defaults to the latest)', parseVersion)
    .option('--branch <branch>', 'new branch name (defaults to artifacts/<name>-v<version>)')
    .option('--base <ref>', 'PR base at its current origin tip (defaults to refs/remotes/origin/HEAD)')
    .option('--owner <node-id>', 'architecture node that owns docs/artifacts/**')
    .option('--json', 'Print the published commit and pull request URL as JSON')
    .action((name: string, options: PublishOptions) => run('publish', (runtime, repoRoot) => {
      const result = runtime.pageEffects.publishPage(env, repoRoot, {
        name,
        ...(options.version === undefined ? {} : { version: options.version }),
        ...(options.branch === undefined ? {} : { branch: options.branch }),
        ...(options.base === undefined ? {} : { base: options.base }),
        ...(options.owner === undefined ? {} : { owner: options.owner }),
      });
      if (options.json === true) writeJson(stdout, result);
      else stdout(renderPublish(result));
    }));

  return page;
}
