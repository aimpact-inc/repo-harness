import type { Command } from 'commander';

export type CommandOutput = {
  readonly fields: readonly string[];
  readonly max_text_lines: number;
} & (
  | { readonly max_bytes: number; readonly items?: never }
  | { readonly items: { readonly field: string; readonly max_count: number; readonly fields?: readonly string[] }; readonly max_bytes?: never }
);

interface OutputDeclaration {
  readonly output: CommandOutput;
  readonly globals?: readonly string[];
}

const OUTPUTS = new WeakMap<Command, OutputDeclaration>();

/** Omit globals to inherit all ancestor options. A list restricts them by Commander attribute name. */
export function registerCommandOutput<T extends Command>(command: T, output: CommandOutput, globals?: readonly string[]): T {
  if (OUTPUTS.has(command)) throw new Error(`command "${command.name()}" already declares output`);
  OUTPUTS.set(command, { output, globals });
  return command;
}

export function commandOutput(command: Command): OutputDeclaration | undefined {
  return OUTPUTS.get(command);
}
