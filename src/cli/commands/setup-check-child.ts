// Child process entry of the setup collector (collector.ts). It runs the setup
// check builder once and writes the projected public snapshot as one JSON line.
// The parent decodes that line strictly; stderr is discarded.
//
// Construct DoctorPorts directly instead of importing `../index` so this child
// does not load every unrelated CLI command module (~60 MB RSS overhead).

import { githubRemoteRepository } from '../../core/board/source';
import { attentionWatchDoctorCheck } from '../../effects/board/attention-inbox/attention-watch';
import { readLocalRepositoryId } from '../../effects/board/github-reads';
import { attentionHostPorts } from '../../effects/terminal/herdr-board-ports';
import { localOnlyCommandPaths } from '../installer/command-environment';
import { readRecordedSelection, registerSelectedArchitecturePorts } from '../installer/architecture-selection';
import type { DoctorPorts } from './doctor';
import { collectSetupSnapshotNow } from './setup-snapshot';

const doctorPorts: DoctorPorts = {
  attentionWatchCheck: (cwd) => attentionWatchDoctorCheck(
    attentionHostPorts(),
    () => readLocalRepositoryId({ repo_root: cwd }, url => githubRemoteRepository(url) !== null),
  ),
  localOnlyCommands: () => {
    const { buildProgram } = require('../index') as typeof import('../index');
    return localOnlyCommandPaths(buildProgram());
  },
};

// This process collects a real setup snapshot, so it must register the
// recorded architecture selection just like the CLI, without importing its
// unrelated command or transaction machinery. No selection means no provider.
await registerSelectedArchitecturePorts(readRecordedSelection(), async () =>
  (await import('./architecture-setup')).CLI_ARCHITECTURE_PROVIDERS);

// Exit once the line is flushed so a probe handle left open cannot hold the child past its output.
process.stdout.write(`${JSON.stringify(collectSetupSnapshotNow(doctorPorts))}\n`, () => process.exit(0));
