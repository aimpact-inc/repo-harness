import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'child_process';
import { readdirSync } from 'fs';
import { join } from 'path';
import type {
  EffectiveState,
  StateSnapshot,
} from '../../src/core/state/types';
import {
  buildStateSnapshot,
  resolveEffectiveState,
} from '../../src/effects/state/resolve-effective-state';
import {
  EFFECTIVE_STATE_SCENARIOS,
  HOOK_ENTRY,
  createEffectiveStateFixture,
  effectiveStateCliRiskArgs,
  runStateCli,
} from './effective-state-fixture';

const FIXTURES = join(import.meta.dir, 'fixtures');

// The adapter-parity cells synchronously exercise multiple real CLI/hook child
// processes. Under the full-suite scheduler, spawnSync can keep the test body
// blocked well beyond the command-line default before Bun can observe a test
// timeout. Size this file-level harness budget above the measured loaded path;
// production state/lock deadlines remain independently bounded.
setDefaultTimeout(300_000);

const COMPACT_FIELDS = [
  'protocol',
  'kind',
  'task_id',
  'phase',
  'state_version',
  'state_revision',
  'workflow_profile',
  'requested_workflow_profile',
  'risk_floor',
  'profile_reasons',
  'blockers',
  'stale_sources',
  'conflicting_sources',
  'next_action',

  'guidance',
] as const satisfies readonly (keyof EffectiveState)[];

const AUTHORITY_FIELDS = [
  'protocol',
  'kind',
  'task_id',
  'state_version',
  'state_revision',
  // Authority, subject, evidence, and projection revisions are all computed
  // independently of the calling risk/operation input (LSC-04), so -- like
  // the other fields in this set -- they must be identical between a
  // risk-bearing "requested" resolve and the zero-risk "inspect" resolve.
  'authority_revision',
  'subject_revision',
  'projection_revision',
  'stale_sources',
  'conflicting_sources',
] as const satisfies readonly (keyof EffectiveState)[];

const POLICY_FIELDS = [
  'phase',
  'workflow_profile',
  'requested_workflow_profile',
  'risk_floor',
  'profile_reasons',
  'blockers',
  'next_action',
] as const satisfies readonly (keyof EffectiveState)[];

function fields(state: object, names: readonly (keyof EffectiveState)[]): Record<string, unknown> {
  const record = state as Readonly<Record<keyof EffectiveState, unknown>>;
  return Object.fromEntries(names.map((field) => [field, record[field]]));
}

function runPublicHook(cwd: string): StateSnapshot {
  const result = spawnSync(process.execPath, [HOOK_ENTRY, 'state-snapshot', '--json'], {
    cwd,
    encoding: 'utf-8',
  });
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  return JSON.parse(result.stdout) as StateSnapshot;
}

describe('Effective State adapter authority parity and policy boundaries', () => {
  test('the parity matrix covers every ESA-01 golden scenario', () => {
    const goldenNames = readdirSync(FIXTURES)
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.replace(/\.json$/, ''))
      .sort();
    expect(EFFECTIVE_STATE_SCENARIOS.map((scenario) => scenario.name).sort()).toEqual(goldenNames);
  });

  for (const scenario of EFFECTIVE_STATE_SCENARIOS) {
    test(`${scenario.name}: requested CLI parity and default inspect adapter contract`, () => {
      const fixture = createEffectiveStateFixture({ includeLegacyActivePlan: true });
      const nowMs = Date.now();
      try {
        scenario.setup?.(fixture.cwd, nowMs);
        const requested = resolveEffectiveState(fixture.cwd, nowMs, scenario.risk);
        const cli = runStateCli(fixture.cwd, [
          'state', 'resolve', '--json', ...effectiveStateCliRiskArgs(scenario.risk),
        ]);
        const cliState = JSON.parse(cli.stdout) as EffectiveState;
        expect(fields(cliState, COMPACT_FIELDS)).toEqual(fields(requested, COMPACT_FIELDS));
        expect(cli.status).toBe(requested.blockers.length > 0 ? 1 : 0);

        const inspect = resolveEffectiveState(fixture.cwd, nowMs, {
          targetPaths: [],
          operationKind: 'inspect',
        });
        expect(fields(requested, AUTHORITY_FIELDS)).toEqual(fields(inspect, AUTHORITY_FIELDS));

        const hook = runPublicHook(fixture.cwd);
        expect(hook).toEqual(buildStateSnapshot(fixture.cwd, nowMs));

        if (scenario.name === 'profile-below-strict-floor') {
          expect(fields(requested, POLICY_FIELDS)).not.toEqual(fields(inspect, POLICY_FIELDS));
          expect(fields(cliState, POLICY_FIELDS)).toEqual(fields(requested, POLICY_FIELDS));
        }
      } finally {
        fixture.cleanup();
      }
    });
  }

});
