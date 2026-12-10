import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONTRACT_DRIFT_PACKET_SCHEMA_VERSION,
  contractDriftFindingId,
  contractDriftPacketDigest,
  type ContractDriftFindingV1,
  type ContractDriftPacketV1,
} from 'archctx-contracts';
import type { Runtime } from '@botiverse/oar';
import { scriptedRuntime } from '@botiverse/oar/testing';
import { startOperatorServer } from '../../src/effects/operator/server';
import { registerRepoHarnessRepo, repoHarnessRepoIdFor } from '../../src/effects/repo-registry';

function makePacket(blockers: readonly ContractDriftFindingV1[]): ContractDriftPacketV1 {
  const base = {
    schemaVersion: CONTRACT_DRIFT_PACKET_SCHEMA_VERSION,
    repositoryId: 'repo.demo1234',
    worktreePath: '/private/secret/host/path/demo-repo',
    baseSha: 'a'.repeat(40),
    headSha: 'working-tree',
    light: blockers.length > 0 ? ('red' as const) : ('green' as const),
    autoExtinguishReady: blockers.length === 0,
    activeIntents: [{ id: 'local-first-desktop', title: 'Local-First Desktop Steward' }],
    blockers: [...blockers],
    advisories: [],
    provenance: {
      comparisonScope: 'head-to-worktree' as const,
      projectionFresh: true,
      filesEvaluated: 1,
      hunksEvaluated: 1,
    },
  };
  return { ...base, packetDigest: contractDriftPacketDigest(base) };
}

describe('Architecture Steward drift read and OAR repair bridge (Wave 3 R1+R2)', () => {
  test('serves redacted incremental drift, dispatches OAR repair without embedded terminal, and extinguishes red light on verify-green', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rh-arch-steward-'));
    try {
      const home = join(root, 'home');
      const repoDir = join(root, 'demo-repo');
      mkdirSync(join(home, '.repo-harness'), { recursive: true });
      mkdirSync(repoDir, { recursive: true });
      writeFileSync(
        join(home, '.repo-harness', 'config.json'),
        JSON.stringify({ agents: { enabled: ['claude'], uses: { docs: [], review: [] }, default_docs: null } }, null, 2),
      );
      const env = { ...process.env, HOME: home, REPO_HARNESS_HOME: join(home, '.repo-harness') };
      mkdirSync(join(repoDir, '.ai', 'harness'), { recursive: true });
      writeFileSync(join(repoDir, '.ai', 'harness', 'policy.json'), '{}');
      const reg = registerRepoHarnessRepo(repoDir, 'manual', { env, requireAdopted: false });
      expect(reg.registered).toBe(true);
      const repoId = repoHarnessRepoIdFor(reg.path);
      const findingId = contractDriftFindingId({
        profileId: 'local-first-desktop',
        invariantId: 'forbid-core-io',
        kind: 'intent-forbidden-runtime-import',
        file: 'src/core/order.ts',
        addedLines: [12],
        offendingSpecifier: 'node:fs',
      });
      const blocker: ContractDriftFindingV1 = {
        id: findingId,
        kind: 'intent-forbidden-runtime-import',
        visualLens: 'topology',
        affectedNodes: ['capability.core.order'],
        diffAttribution: { file: 'src/core/order.ts', addedLines: [12], offendingSpecifier: 'node:fs' },
        blastRadius: { upstreamCallers: ['capability.app.checkout'], downstreamTargets: [] },
        humanSummary: 'Pure core module imports node:fs directly.',
        agentRepairDirective: {
          why: 'Direct filesystem I/O in src/core breaks deterministic pure domain tests.',
          howToFix: 'Inject an effect port interface from src/effects instead of importing node:fs.',
          verifyCommand: 'rh arch checkpoint --verify-green --json',
        },
        profileId: 'local-first-desktop',
        invariantId: 'forbid-core-io',
        severity: 'error',
      };

      let repaired = false;
      const promptsSeen: string[] = [];
      const fakeOar: Runtime = scriptedRuntime({
        id: 'claude',
        model: 'scripted',
        turn: (turn) => {
          promptsSeen.push(String((turn as unknown as Record<string, unknown>).input ?? JSON.stringify(turn)));
          repaired = true;
          turn.say('Extracted OrderStoragePort into src/effects and restored pure core.');
        },
      });

      const server = await startOperatorServer({
        host: '127.0.0.1',
        port: 0,
        env,
        architecture_steward: {
          runtime: {
            open: async (_id, opts) => fakeOar.session({ kind: 'available', via: 'bundled' }, { cwd: opts.cwd }),
          },
          read_drift: (_path, verifyGreen) =>
            verifyGreen && repaired ? makePacket([]) : makePacket([blocker]),
        },
      });

      try {
        // 1. Read live incremental drift: worktreePath must be stripped, blocker & activeIntents present
        const driftRes = await fetch(`${server.url}/api/v1/repositories/${repoId}/architecture/drift`, {
          headers: { Host: `127.0.0.1:${server.port}` },
        });
        expect(driftRes.status).toBe(200);
        const driftJson = (await driftRes.json()) as Record<string, unknown>;
        expect(driftJson.light).toBe('red');
        expect(JSON.stringify(driftJson)).not.toContain('/private/secret/host/path');
        expect((driftJson.blockers as Array<{ id: string }>)[0]?.id).toBe(findingId);

        // 2. Dispatch OAR repair via audited write channel
        const postRes = await fetch(`${server.url}/api/v1/architecture/repairs`, {
          method: 'POST',
          headers: {
            Host: `127.0.0.1:${server.port}`,
            Origin: server.url,
            'Sec-Fetch-Site': 'same-origin',
            'Content-Type': 'application/json',
            'X-Repo-Harness-Write-Token': server.write_token,
          },
          body: JSON.stringify({
            request_id: '11111111-1111-4111-8111-111111111111',
            repository_id: repoId,
            finding_id: findingId,
          }),
        });
        expect(postRes.status).toBe(202);
        const accepted = (await postRes.json()) as { repair_id: string };

        // 3. Poll repair view until completed + verified_green extinguish
        let view: { state: string; verification: string; summary: string } | null = null;
        for (let i = 0; i < 40; i += 1) {
          const pollRes = await fetch(`${server.url}/api/v1/architecture/repairs/${accepted.repair_id}`, {
            headers: { Host: `127.0.0.1:${server.port}` },
          });
          expect(pollRes.status).toBe(200);
          view = (await pollRes.json()) as { state: string; verification: string; summary: string };
          if (view.state !== 'running' && view.verification !== 'pending') break;
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(view?.state).toBe('completed');
        expect(view?.verification).toBe('verified_green');
        expect(promptsSeen[0]).toContain(findingId);
        expect(promptsSeen[0]).toContain('rh arch checkpoint --verify-green --json');
      } finally {
        await server.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
