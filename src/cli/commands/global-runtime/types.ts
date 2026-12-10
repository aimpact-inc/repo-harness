import type { RuntimeTransactionContext } from '../../../effects/locking/runtime-transaction-lock';
import type { ReportLanguageFlag } from "../../installer/global-context";
import type { InstallTargetSpec } from "../install";
import type { OverrideSelection } from "../../../core/host-config/override";
import type { InstallProfile } from "../../../effects/host-config/install-state";
import type { PluginId } from "../../../core/skill-surface/plugin-manifest";

export interface CandidateHandoffContext {
  /** Created by the parent transaction; never accepted from the public CLI. */
  readonly transactionId: string;
  readonly transactionBackupRoot: string;
  readonly parentToken: string;
}

export interface GlobalRuntimeOptions {
  transaction?: string;
  runtimeLock?: RuntimeTransactionContext;
  sourceRoot?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  target?: InstallTargetSpec;
  installCli?: boolean;
  installSpec?: string;
  syncSkill?: boolean;
  hostAdapters?: boolean;
  externalSkills?: boolean;
  obsidianSkills?: boolean;
  /** The plugin selection to project. Omitted, the recorded selection of the install state. */
  plugins?: readonly PluginId[];
  /** The host profile to project. Omitted, the recorded profile of the install state, or `local` with no state. */
  profile?: InstallProfile;
  updateMode?: boolean;
  /** Render inputs for a Global Working Rules block that records none. A recorded header wins. */
  reportLanguage?: ReportLanguageFlag;
  /** The user's `--override` selection, checked by the caller before any write. */
  overrides?: OverrideSelection;
  /** Internal-only capability proving that the caller owns the outer transaction. */
  candidateHandoff?: CandidateHandoffContext;
  mcpLocalConfigCheck?: McpLocalConfigCheck;
}

/** The mcp plugin's read-only check of its local config; its code is loaded only by the CLI root. A refusal detail holds no file content. */
export type McpLocalConfigCheck = (env: NodeJS.ProcessEnv) => { readonly status: 'ok' | 'skipped' | 'failed'; readonly detail: string };

export interface GlobalRuntimeStep {
  /** The host path that the gate refused to replace; the selection commit counts the user's copy as present. */
  refused_path?: string;
  step: string;
  status: "ok" | "skipped" | "failed";
  command?: readonly string[];
  detail?: string;
  stdout?: string;
  stderr?: string;
}

export interface GlobalRuntimeResult {
  exitCode: number;
  steps: GlobalRuntimeStep[];
  lines: string[];
  stdout: string;
  stderr: string;
}
