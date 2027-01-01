// Child process entry of the setup collector (collector.ts). It runs the setup
// check builder once and writes the projected public snapshot as one JSON line.
// The parent decodes that line strictly; stderr is discarded.

import { CLI_PORTS, ensureArchitectureSelection } from '../index';
import { collectSetupSnapshotNow } from './setup-snapshot';

// The lazy CLI composition root owns provider registration. Do not import
// plugin internals from the operator surface or build the command catalog.
ensureArchitectureSelection();

// Exit once the line is flushed so a probe handle left open cannot hold the child past its output.
process.stdout.write(`${JSON.stringify(collectSetupSnapshotNow(CLI_PORTS.doctor))}\n`, () => process.exit(0));
