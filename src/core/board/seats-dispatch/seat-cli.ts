import { fileURLToPath } from 'node:url';

/** Pinned runtime and CLI entry shared by the launch wrapper and its seat MCP config. */
const SEAT_CLI_ENTRY = fileURLToPath(new URL('../../../cli/index.ts', import.meta.url));

export function seatCliArgv(): readonly string[] {
  return [process.execPath, SEAT_CLI_ENTRY];
}
