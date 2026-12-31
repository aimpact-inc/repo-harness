import { fileURLToPath } from 'node:url';
import { runSetupProcess } from '../setup/collector';
import { isLeftoverShell } from '../terminal/herdr-board-ports';
import { hcGetAsync, hcKillAsync, hcSendAsync } from '../terminal/herdr-core';
import type { PmWorkPorts } from './pm-dispatch-tools';

const RH_CLI_ENTRY = fileURLToPath(new URL('../../cli/index.ts', import.meta.url));

/** A dispatch opens a worktree and a terminal, and a merge waits for GitHub. */
const PM_WORK_TIMEOUT_MS = 10 * 60_000;

/** The production ports of the PM's work: the rh CLI in the primary checkout, and the terminals that carry its label. */
export function pmWorkPorts(env: NodeJS.ProcessEnv, checkout: () => string | null): PmWorkPorts {
  return {
    run_rh: async (argv, signal) => {
      const cwd = checkout();
      if (cwd === null) return { ok: false, stdout: '', stderr: 'The repository is not registered.' };
      const result = await runSetupProcess([RH_CLI_ENTRY, ...argv], { cwd, env, timeout_ms: PM_WORK_TIMEOUT_MS, signal, service: 'pm-chat', capture_stderr: true });
      return result.ok ? { ok: true, stdout: result.stdout, stderr: '' } : { ok: false, stdout: result.stdout ?? '', stderr: result.stderr ?? `rh did not finish (${result.code}). Its work can still go on.` };
    },
    agent_ended: async terminal => isLeftoverShell(await hcGetAsync(terminal, { env })),
    send: (terminal, text) => hcSendAsync(terminal, text, { env }),
    stop: terminal => hcKillAsync(terminal, { env }),
  };
}
