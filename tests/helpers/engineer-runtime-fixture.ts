import { spyOn } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import * as herdrCore from '../../src/effects/terminal/herdr-core';
import { RH_LABEL, RH_NOTIFY_LABELS, RH_ROLE } from '../../src/effects/terminal/herdr-labels';
import { taskSessionKey } from '../../src/effects/git/repository-identity';
import { randomUUID } from 'node:crypto';
import { readTaskAgent, sameSessionData, taskSessionDirectory, type HerdrTaskAgentSpec, type HerdrTaskBinding, type StartIntent } from '../../src/effects/terminal/task-session-record';
import { ensureSessionDirectory, processIdentity, readSessionArtifact, writeSessionArtifact } from '../../src/effects/terminal/task-session-io';
import { observeTaskSessionAdmission } from '../../src/effects/terminal/task-session-admission';
import { registerTaskWorktree } from '../../src/effects/terminal/runtime-closeout';
import { recordWorktree } from '../../src/effects/git/worktree-record';
import type { TaskSessionAuthority } from '../../src/effects/admission/admission-source';
import { taskRepository } from '../../src/effects/git/task-repository';

/** A stable hc `t<n>` address for the offline terminal of one role. */
export function offlineTerminalAddress(role: string): string {
  return `t${1 + [...role].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 9_000, 7)}`;
}

/** In-process herdr-core transport double for one task agent. The provider is the test process unless
 * `pid` names another; the parent terminal works in the execution root. The caller restores the spies. */
export function mockOfflineHerdr(root: string, spec: HerdrTaskAgentSpec, pid = process.pid) {
  const repository = taskRepository(root);
  const address = offlineTerminalAddress(spec.role);
  const intentPath = join(taskSessionDirectory(root, spec.task, spec.role), 'intent.json');
  const foreground = { pid, name: 'bun', argv: [process.execPath], cwd: repository.execution_root };
  const live = { state: 'live' as const, status: null, turn: 0, reason: null, foreground };
  // The labels and name that the product set at hc run; the intent is their only source.
  const agent = () => {
    if (!existsSync(intentPath)) return null;
    const intent = readSessionArtifact<StartIntent>(intentPath);
    return { ...live, address, name: intent.terminal_name, pid, labels: {
      [RH_LABEL.role]: RH_ROLE.taskSession, [RH_LABEL.task]: taskSessionKey(intent.repository.repository_id, spec.task, spec.role),
      [RH_LABEL.request]: intent.intent_id, [RH_LABEL.harness]: spec.harness_kind, ...RH_NOTIFY_LABELS } };
  };
  const unexpected = (call: string) => () => { throw new Error(`unexpected offline hc call: ${call}`); };
  const spies = {
    hcRun: spyOn(herdrCore, 'hcRun').mockImplementation(input => ({ address, name: input.name ?? null, state: 'live' })),
    hcGet: spyOn(herdrCore, 'hcGet').mockImplementation(target => {
      const terminal = agent();
      if (target !== address || !terminal) throw new herdrCore.HerdrCoreError('hc', 'failed', 3, 'not_found');
      return terminal;
    }),
    hcList: spyOn(herdrCore, 'hcList').mockImplementation(unexpected('ls')),
    hcKill: spyOn(herdrCore, 'hcKill').mockImplementation(unexpected('kill')),
    hcRm: spyOn(herdrCore, 'hcRm').mockImplementation(unexpected('rm')),
    hcSend: spyOn(herdrCore, 'hcSend').mockImplementation(unexpected('send')),
  };
  return { spies, address, terminal: agent,
    transport: { mockRestore: () => { for (const spy of Object.values(spies)) spy.mockRestore(); } } };
}

/** Persist a real public task-session binding. The provider is the test process unless `providerPid`
 * names another; this does not start a model or service. A real terminal fixture supplies its
 * observable terminal id, name, intent id and, when needed, process identity. */
export async function writeOfflineTaskAgent(root: string, spec: HerdrTaskAgentSpec, taskAuthority?: TaskSessionAuthority,
  options: { providerPid?: number; providerIdentity?: string; terminalId?: string; terminalName?: string; intentId?: string } = {}): Promise<HerdrTaskBinding> {
  spec = structuredClone(spec);
  const repository = taskRepository(root);
  const dir = taskSessionDirectory(repository.primary_root, spec.task, spec.role);
  const taskAdmission = taskAuthority ? observeTaskSessionAdmission(root, spec, 'herdr-core', taskAuthority) : undefined;
  if (existsSync(join(dir, 'binding.json'))) {
    const existing = readTaskAgent(root, spec.task, spec.role).binding;
    if (existing.runtime !== 'herdr-core') throw new Error('task_agent_spec_changed');
    if (!sameSessionData(existing.task_admission ?? null, taskAdmission ?? null)) throw new Error('task_agent_admission_changed');
    return existing;
  }
  const intentId = options.intentId ?? randomUUID();
  const terminalId = options.terminalId ?? offlineTerminalAddress(spec.role);
  const terminalName = options.terminalName ?? `task-${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const intent: StartIntent = { protocol: 2, runtime: 'herdr-core', repository, intent_id: intentId, terminal_name: terminalName, spec,
    ...(taskAdmission ? { task_admission: taskAdmission } : {}) };
  const pid = options.providerPid ?? process.pid;
  const ownership = { disposition: 'created' as const, intent_id: intentId };
  const binding: HerdrTaskBinding = {
    protocol: 2, repository_id: repository.repository_id, execution_root: repository.execution_root,
    runtime: 'herdr-core', task: spec.task, role: spec.role, harness_kind: spec.harness_kind, endpoint: spec.endpoint,
    max_requests: spec.max_requests, terminal_id: terminalId, terminal_name: terminalName, ownership,
    provider: { pid, identity: options.providerIdentity ?? processIdentity(pid), ownership },
    ...(taskAdmission ? { task_admission: taskAdmission } : {}),
  };
  if (repository.execution_root !== repository.primary_root) {
    recordWorktree(repository.primary_root, repository.execution_root, { creator: 'task', purpose: 'task agent', task_id: spec.task });
  }
  await registerTaskWorktree(repository.execution_root, spec.endpoint);
  ensureSessionDirectory(repository.primary_root, dir);
  writeSessionArtifact(join(dir, 'intent.json'), intent);
  writeSessionArtifact(join(dir, 'launch-intent.json'), { intent_id: intentId });
  writeSessionArtifact(join(dir, 'terminal-created.json'), { intent_id: intentId, terminal_id: terminalId, terminal_name: terminalName });
  writeSessionArtifact(join(dir, 'provider-created.json'), binding);
  writeSessionArtifact(join(dir, 'binding.json'), binding);
  return binding;
}

