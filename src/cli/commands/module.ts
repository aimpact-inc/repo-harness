import { readFileSync } from 'node:fs';
import { Command } from 'commander';
import { declareCommandEnvironment } from '../installer/command-environment';
import { ModuleReadError } from '../../core/architecture/module-view';
import { decodeDocsAnchorsReport } from '../../core/architecture/projection';

function output(json: boolean, read: () => { value: unknown; text: string }): void {
  try {
    const result = read();
    console.log(json ? JSON.stringify(result.value) : result.text);
  } catch (error) {
    const failure = error instanceof ModuleReadError ? error : new ModuleReadError('module_read_failed');
    console.log(JSON.stringify({ error: { code: failure.code, ...(failure.path ? { path: failure.path } : {}) } }));
    process.exitCode = 1;
  }
}

/** Reads one saved JSON result. Any read, parse or contract failure has the given code. */
function savedResult<T>(path: string | undefined, code: string, decode: (value: unknown) => T): T | undefined {
  if (path === undefined) return undefined;
  try { return decode(JSON.parse(readFileSync(path, 'utf8'))); }
  catch { throw new ModuleReadError(code); }
}

/** The architecture plugin reads the model; the root guards this command, and each action loads the reader after the guard. */
const loadModelReader = async () => (await import('../../effects/architecture/model-reader')).ArchitectureModelReader;

export function buildModuleCommand(): Command {
  const command = declareCommandEnvironment(new Command('module'), 'both').description('Read committed architecture facts and export a review prompt.');
  command.command('list').option('--json', 'Output JSON')
    .action(async (options: { json?: boolean }) => {
      const ArchitectureModelReader = await loadModelReader();
      output(options.json === true, () => {
        const value = new ArchitectureModelReader(process.cwd()).list();
        return { value, text: value.modules.map(module => `${module.id}\t${module.state.model_valid}`).join('\n') };
      });
    });
  command.command('review-prompt').argument('<capability-id>').option('--json', 'Output JSON')
    .option('--shard <n>', 'Select one input shard', '1').option('--base <rev>', 'Diff base commit or ref').option('--head <rev>', 'Diff head commit or ref')
    .option('--anchors <file>', 'Saved `rh arch projection anchors --json` output; adds a STALE CITATIONS section')
    .action(async (id: string, options: { json?: boolean; shard: string; base?: string; head?: string; anchors?: string }) => {
      const ArchitectureModelReader = await loadModelReader();
      output(options.json === true, () => {
        if (!/^[1-9][0-9]*$/.test(options.shard)) throw new ModuleReadError('shard_out_of_range');
        if ((options.base === undefined) !== (options.head === undefined)) throw new ModuleReadError('diff_refs_required');
        for (const rev of [options.base, options.head]) if (rev?.startsWith('-')) throw new ModuleReadError('revision_invalid');
        const anchors = savedResult(options.anchors, 'anchors_invalid', decodeDocsAnchorsReport);
        const value = new ArchitectureModelReader(process.cwd()).reviewPrompt(id, { shard: Number(options.shard), base: options.base, head: options.head, anchors });
        return { value, text: value.prompt };
      });
    });
  return command;
}
