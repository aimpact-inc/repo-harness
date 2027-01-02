/** Codex native child context. The harness owns its role, model, and permissions. */
import type { HookHandlerResult } from './handler-contract';
import { appendStandingOrders } from './standing-orders-context';

export function runSubagentContext({ repoRoot }: { readonly repoRoot: string }): HookHandlerResult {
  const startContext = [
    appendStandingOrders(repoRoot, '[repo-harness:subagent-context]'),
    '',
    'Return complete findings in your final response, including:',
    '- files and symbols inspected',
    '- evidence',
    '- risks or uncertainty',
    '- tests or commands run when relevant',
    '- recommended parent action',
  ].join('\n');
  return { exitCode: 0, additionalContext: startContext };
}
