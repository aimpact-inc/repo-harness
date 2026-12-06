import { runMcpDoctor } from './doctor';
import { startMcpStdio } from './transports/stdio';

export interface McpServeOptions {
  repo?: string;
  profile: string;
  enableReader?: boolean;
  allowRoot?: string[];
}

export async function runMcpServeCommand(options: McpServeOptions): Promise<void> {
  await startMcpStdio({
    repo: options.repo,
    profile: options.profile,
    enableReader: options.enableReader === true,
    allowedRoots: options.allowRoot,
  });
}

export function runMcpDoctorCommand(options: { repo?: string; json?: boolean }): void {
  console.log(runMcpDoctor(options).lines.join('\n'));
}
