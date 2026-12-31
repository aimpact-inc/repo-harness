import { fileURLToPath } from 'node:url';
import { runSetupProcess } from '../setup/collector';
import { isLeftoverShell } from '../terminal/herdr-board-ports';
import { hcGetAsync, hcKillAsync, hcSendAsync, hcSendToVerifiedAsync } from '../terminal/herdr-core';
import { RH_LABEL } from '../terminal/herdr-labels';
import { PmWorkNotSubmitted, type PmWorkPorts } from './pm-dispatch-tools';

const RH_CLI_ENTRY = fileURLToPath(new URL('../../cli/index.ts', import.meta.url));

/** A dispatch opens a worktree and a terminal, and a merge waits for GitHub. */
const PM_WORK_TIMEOUT_MS = 10 * 60_000;

/** The production ports of the PM's work: the rh CLI in the primary checkout, and the terminals that carry its label. */
export function pmWorkPorts(env: NodeJS.ProcessEnv, checkout: () => string | null): PmWorkPorts {
  return {
    run_rh: async (argv, signal) => {
      const cwd = checkout();
      if (cwd === null) return { ok: false, stdout: '', stderr: 'The repository is not registered.', not_submitted: true };
      const result = await runSetupProcess([RH_CLI_ENTRY, ...argv], { cwd, env, timeout_ms: PM_WORK_TIMEOUT_MS, signal, service: 'pm-chat', capture_stderr: true });
      return result.ok ? { ok: true, stdout: result.stdout, stderr: '' } : { ok: false, stdout: result.stdout ?? '', stderr: result.stderr ?? `rh did not finish (${result.code}). Its work can still go on.` };
    },
    agent_ended: async terminal => isLeftoverShell(await hcGetAsync(terminal, { env })),
    send: async (terminal, text, expected) => {
      if (expected === undefined) return hcSendAsync(terminal, text, { env });
      let observed: Awaited<ReturnType<typeof hcGetAsync>>;
      try { observed = await hcGetAsync(terminal, { env }); }
      catch { throw new PmWorkNotSubmitted('The selected worker is not observable.'); }
      if (checkout() === null || observed.state !== 'live' || observed.labels[RH_LABEL.repository] !== expected.repository_id
        || observed.labels[RH_LABEL.issue] !== String(expected.issue) || observed.labels[RH_LABEL.seat] !== expected.seat) {
        throw new PmWorkNotSubmitted('The selected worker no longer belongs to this project issue and seat.');
      }
      return hcSendToVerifiedAsync(observed.address, text, { env });
    },
    stop: terminal => hcKillAsync(terminal, { env }),
  };
}
