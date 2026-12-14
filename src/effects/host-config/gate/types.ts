import {
  type CodegraphRetirementHost,
  type FileBaseline,
  type FileFormat,
  type FileRecord,
  type FragmentEdit,
  type FragmentRecord,
  type FragmentRequest,
  type HostConfigBackupPolicy,
  type HostConfigLedger,
  type PathRecord,
  type Sha256,
  type SkippedOverride,
  type ToolId,
} from '../../../core/host-config/types';
import { type UserPathPort } from '../../../core/host-config/path-entry';
import {
  type PathEntry,
} from '../whole-path';
import { type HostConfigFragmentDeclaration, type HostConfigUnattributedDiff } from '../delegated';

export interface HostConfigFileChange {
  readonly path: string;
  readonly fragments: readonly FragmentRequest[];
  /** An earlier rh version wrote this path before the ledger existed. */
  readonly baselineUnknown?: boolean;
  /** Default `whole-file`. */
  readonly backup?: HostConfigBackupPolicy;
}

export interface HostConfigApplyResult {
  readonly written: readonly string[];
  readonly skipped: readonly SkippedOverride[];
}

export interface HostConfigDelegateResult {
  /** The path-record keys whose entry the writer changed, and the files whose declared fragment records changed. */
  readonly changed: readonly string[];
  /** The declared files that the writer changed outside their declared fragments. */
  readonly unattributed: readonly HostConfigUnattributedDiff[];
}

/** A whole path, the declared fragments of a shared host file (the `delegated` strategy, #2852), or a shared tool (#2853). */
export type HostConfigDelegateDeclaration = HostConfigPathDeclaration | HostConfigFragmentDeclaration | HostConfigToolDeclaration;

/**
 * The entries of a shared tool in its install directory, outside the host
 * roots (#2853). The writer gets the directory, links followed. An entry that
 * the writer creates gets a tool record; a recorded entry that still held its
 * recorded bytes follows the writer; an entry that existed with no record is
 * never claimed.
 */
export interface HostConfigToolDeclaration {
  readonly tool: ToolId;
  readonly version: string;
  readonly directory: string;
  readonly entries: readonly string[];
}

/** A tool entry that is gone now, so its record goes (`releaseAbsentTools`). */
export interface HostConfigToolRevertEntry {
  readonly tool: ToolId;
  readonly path: string;
  readonly action: 'already_absent';
}

/** One whole entry for the gate to write at a host path, owned by `owner` (`core` or a plugin id). */
export interface HostConfigPathWrite {
  readonly path: string;
  readonly owner: string;
  readonly entry: PathEntry;
  /**
   * The user's word to replace a file that rh does not own (`--force`): the
   * gate keeps that file in the vault first and records `replaced`.
   */
  readonly replace?: boolean;
  /** The file that the caller planned from: the gate writes and keeps a vault copy only while the entry still holds these bytes. */
  readonly expected?: Sha256;
}

/** A host path that an out-of-process writer may write, owned by `owner`. */
export interface HostConfigPathDeclaration {
  readonly path: string;
  readonly owner: string;
  /** As in `HostConfigPathWrite`: the writer may replace a file that rh does not own. */
  readonly replace?: boolean;
  /**
   * The exact link target that makes an unrecorded link rh's: the gate adopts
   * the path only while no record names it and the link still holds this target.
   */
  readonly adopt?: string;
}

export interface HostConfigPathOptions {
  /**
   * The runtime transaction directory. Before the gate replaces or removes an
   * entry that rh owns, it keeps a copy here, so a rollback of the transaction
   * can put it back; the transaction deletes the directory at commit.
   */
  readonly transaction?: string;
  /**
   * Where a write puts its bytes before the rename onto `target`; by default
   * a name beside the target. The repository scope stages in a guarded rh
   * directory instead, so a kill leaves no copy that Git can stage (#2854).
   */
  readonly stage?: (target: string) => string;
}


export interface HostConfigRevertEntry {
  readonly path: string;
  /**
   * `released`: the file already equals its backup (rh's fragments were its
   * text), so only the records go. `already_absent`: the file is missing, so
   * only its records go. `kept_edited`: the file and its records stay because
   * the file is not as rh recorded it. `failed`: the reverted bytes would not
   * equal the known baseline, so nothing is written and every record and
   * vault copy stays.
   */
  readonly action: 'removed' | 'restored' | 'text_removed' | 'released' | 'already_absent' | 'kept_edited' | 'failed';
  /** The selectors of the fragments that stay in a kept file. */
  readonly kept?: readonly string[];
  /** The selectors whose lookup was refused or unreadable during revert (unparseable file, ambiguous entry, unsupported spelling). */
  readonly uninspected?: readonly string[];
  /** The selectors whose text changes in a file that also keeps edited fragments. */
  readonly changed?: readonly string[];
  /** The vault copy of the file that rh replaced, when a kept record has one: the user's way back. */
  readonly vault?: string;
  /**
   * `proved`: the result was checked equal to the file before rh. `unknown`:
   * rh has no record of the file before it, so equality cannot be proved.
   */
  readonly baseline?: 'proved' | 'unknown';
  /**
   * With `kept_edited`: `host_config_entry_replaced` when the path holds rh's bytes in another file-system entry (a copy or a
   * restore), `host_config_identity_missing` when its record has no identity (#3266).
   */
  readonly code?: 'host_config_restore_mismatch' | 'host_config_entry_replaced' | 'host_config_identity_missing' | 'host_config_entry_absent' | 'host_config_retired_link';
}

/** A fragment that an earlier rh version wrote, as its old record names it. */
export interface AdoptedFragment {
  readonly owner: string;
  readonly selector: string;
  readonly kind: FragmentRecord['kind'];
  readonly inserted: string;
  readonly preimage?: string;
  readonly historical_ownership?: FragmentRecord['historical_ownership'];
}

/**
 * One-shot migration of a file that an earlier rh version wrote before the
 * ledger existed. `backup` is the file before rh, rebuilt from the old record.
 * The kind is `created` when `backup` is null, unless the migration names
 * `text_block` for a file that rh only added to and keeps no copy of.
 */
export interface HostConfigAdoption {
  readonly kind?: 'created' | 'text_block';
  readonly backup: Buffer | null;
  readonly fragments: readonly AdoptedFragment[];
  readonly externalChange: boolean;
}

export interface HostConfigRevertOptions {
  /** Report what the revert would do and write nothing. */
  readonly dryRun?: boolean;
  /** Take out only the fragments of this owner; the file records stay. */
  readonly owner?: string;
  /** Take out only the fragments at these selectors; the file records stay. */
  readonly selectors?: readonly string[];
  /** Require each requested file that exists to be a readable JSON object, even without records. */
  readonly requireJsonObject?: boolean;
}

export interface HostConfigGateOptions {
  readonly env?: NodeJS.ProcessEnv;
  /**
   * A dry run or a preview: the gate reads the ledger as the schema move would
   * leave it (`readProjectedLedger`), every revert is a dry run, and every
   * other write is refused.
   */
  readonly preview?: boolean;
}

/** The result of `removeEditedBlock`: the vault path of the whole-file copy; null in a dry run. */
export interface HostConfigBlockRemoval {
  readonly path: string;
  readonly selector: string;
  readonly recovery: string | null;
}

export interface HostConfigPlannedPath {
  readonly path: string;
  readonly key: string;
  readonly host: PathRecord['host'];
  readonly action: 'create' | 'update' | 'unchanged';
}

export interface HostConfigPathPlan {
  readonly entries: readonly HostConfigPlannedPath[];
  readonly refusals: readonly Error[];
}

export interface HostConfigGate {
  apply(changes: readonly HostConfigFileChange[]): HostConfigApplyResult;
  /**
   * Read-only preflight and action planner for whole-path writes, using the
   * same admission, overlap, link-boundary, and ownership checks as
   * `writePaths` without writing anything to disk.
   */
  planPaths(writes: readonly HostConfigPathWrite[]): HostConfigPathPlan;
  /**
   * Write whole entries (a file, a link, a directory tree) and record each as
   * a path record before it is published. An existing path must be rh's (a
   * current record of the same owner), an adoptable host symlink, or
   * a file under `replace`, which goes to the vault first.
   */
  writePaths(writes: readonly HostConfigPathWrite[], options?: HostConfigPathOptions): readonly string[];
  /**
   * Only for out-of-process writers: `run` gets one destination per
   * declaration, in order: the path-record key of a whole path (parent links
   * followed, leaf kept), and the file of a fragment declaration (links
   * followed). The gate keeps the files that `replace` lets the writer replace
   * in the vault before `run`, and records each entry that the writer changed
   * after it, and each adopted link also when the writer left it unchanged. A
   * changed path that rh did not own and that `replace` did not allow is
   * reported and not recorded. A fragment declaration records only the
   * declared fragments by `settleDelegatedFragments`; a change outside them is
   * returned in `unattributed` and marks the file `external_change`, so no
   * revert restores or removes the whole file. A failed `run` still gets its
   * records, so that a transaction rollback can undo them, and then throws.
   */
  delegate(declared: readonly HostConfigDelegateDeclaration[], run: (destinations: readonly string[]) => void, options?: HostConfigPathOptions): HostConfigDelegateResult;
  /**
   * Append `entry` to the user `Path` value for a tool that has a record,
   * unless an entry already lists it. The tool record gets the exact text
   * before the write; a failed write takes it out again.
   */
  addUserPathEntry(tool: ToolId, entry: string, port: UserPathPort): 'listed' | 'added';
  /**
   * Release each tool entry that is gone now: a file, link or tree that is
   * absent, a created directory that is absent, and, with `port`, a user PATH
   * entry that no entry of the value lists. A target that comes back later is
   * then not rh's. A dry run (or a preview gate) reports and writes nothing.
   */
  releaseAbsentTools(port: (() => UserPathPort) | null, options?: { readonly dryRun?: boolean }): readonly HostConfigToolRevertEntry[];
  /**
   * Undo the path records of the named paths, which the caller takes from the
   * records that may grant a removal (`readPathRecords`): a `created` entry goes
   * while it is current, a `replaced` file gets the user file back while it
   * still holds rh's bytes, and a `user_managed` record is released. A changed
   * entry stays with its record and is reported `kept_edited`. Retirement
   * releases edited created claims and keeps unresolved replaced claims with
   * their vault paths.
   */
  revertPaths(paths: readonly string[], options?: WholePathRevertOptions): readonly HostConfigRevertEntry[];
  /** Prune recorded Antigravity agent directories in the caller's plan after its transaction commits. */
  cleanupAntigravityAgentDirectories(directories: readonly string[]): void;
  /**
   * The user's word that they keep each file in `kept`: its record becomes
   * `user_managed` with the file's current hash. Every other `user_managed`
   * record of a path in `scope` goes. `kept` must be inside `scope`.
   */
  keepUserPaths(owner: string, scope: readonly string[], kept: readonly string[]): void;
  /**
   * One-shot migration: rh's current file at `path` replaced the user file
   * `backup` before the ledger had path records. The backup goes to the vault
   * and the record becomes `replaced`. The path must have no record or a
   * current `created` record of `owner`. The transaction records the import so that
   * a rollback can undo it without replacing the live file.
   */
  adoptReplacedPath(path: string, owner: string, backup: Buffer, transaction?: string): void;
  /**
   * Undo rh's recorded writes, for the named paths or for all; a path without
   * a record is not touched. With an owner or selector filter, only the
   * matching fragments go, by the per-fragment rule.
   */
  revert(paths?: readonly string[], options?: HostConfigRevertOptions): readonly HostConfigRevertEntry[];
  /**
   * Record a file that has no record, with `baseline.state: unknown` and
   * `committed` set to the current file. It writes no host file. A path that
   * already has a record keeps it (`recorded`), so a migration can run again.
   */
  adopt(path: string, adoption: HostConfigAdoption): 'adopted' | 'recorded';
  /**
   * Take out text that no fragment record names (a hook entry that an earlier
   * rh version wrote) from a file that hashes to `expectedSha256`. Each removal
   * gets the content after the removals before it and must return a pure
   * deletion of text in it. The file before goes to the vault as the record's
   * `external_backup`, and no fragment record is added: a revert never puts
   * the removed text back. The hash of the written file, or null when the
   * removals change nothing.
   */
  removeUnrecordedText(path: string, expectedSha256: Sha256, removals: readonly ((content: string) => FragmentEdit)[]): Sha256 | null;
  /** The fragment records of one path, its links followed. */
  recorded(path: string): readonly FragmentRecord[];
  /**
   * The user's word to take out the one recorded marked block of `path`, also
   * when the user edited it. The whole file goes to the vault as a recovery
   * copy, recorded before the write; GC never deletes it.
   */
  removeEditedBlock(path: string, options?: { readonly dryRun?: boolean }): HostConfigBlockRemoval;
  /**
   * Record durable per-host proof in the ledger that the one-shot CodeGraph
   * host-config retirement ran for `host` in `release`. Requires an active
   * host-config file transaction so rollback leaves no marker. Returns `true`
   * when written and `false` when the host already carries a marker.
   */
  recordCodegraphRetired(host: CodegraphRetirementHost, release: string, options?: { readonly at?: string }): boolean;
}

/** One write of a revert and the ledger change that it makes. */
export interface RevertStep {
  /**
   * `delete`: the write takes an entry or rh's added text away, so its claim
   * leaves the ledger before it. `restore`: the write gives the user's bytes
   * back, so its claim stays until it lands. `release`: no write; the claim
   * goes at once.
   */
  readonly kind: 'delete' | 'restore' | 'release';
  readonly write?: () => void;
  readonly commit: (ledger: HostConfigLedger) => HostConfigLedger;
}

export type WholePathRevertOptions = HostConfigPathOptions & {
  /** Recorded directories that also go when they are empty; one that holds a dropped entry needs no mention. */
  readonly directories?: readonly string[];
} & (
  { readonly retire?: false; readonly expected?: readonly HostConfigRevertEntry[] }
  | { readonly retire: true; readonly expected?: never }
);

/** What a revert knows about one recorded file. */
export interface FileRevertInput {
  readonly path: string;
  /** The file record's format; absent on an older record, where the path's name gives it. */
  readonly format?: FileFormat;
  readonly kind: FileRecord['kind'];
  readonly hasBackup: boolean;
  readonly externalChange: boolean;
  /** The file hashes to the record's `committed`. */
  readonly committed: boolean;
  readonly existed: boolean;
  /** The requested path is there while the file that it names is missing: a link that dangles. */
  readonly requestedPresent?: boolean;
  /** The file's bytes; null when it is missing or not a regular file. */
  readonly bytes: Buffer | null;
  /** The bytes before rh, for the whole-file restore. */
  readonly backup: () => Buffer;
  /** The records that this revert takes out, after its filter. */
  readonly own: readonly FragmentRecord[];
  /** Every record of the file. */
  readonly all: readonly FragmentRecord[];
  readonly filtered: boolean;
  /** The caller scopes the revert to an exact addition and keeps the container. */
  readonly preserveContainer?: boolean;
  /** The file before rh; absent for a record that a migration has not written yet, which counts as unknown. */
  readonly baseline?: FileBaseline;
  /** The vault reference of `backup`. */
  readonly backupReference?: Sha256 | null;
}

export interface FileRevertPlan {
  readonly entry: HostConfigRevertEntry;
  /** `restores`: the write puts user bytes back; false when it only takes out rh's added text, which makes it a removal. */
  readonly write: { readonly kind: 'remove' } | { readonly kind: 'replace'; readonly content: Buffer; readonly restores: boolean } | null;
  /** `drop`: the file record goes; `update`: it stays and `committed` follows the write; `keep`: it stays as it is. */
  readonly record: 'drop' | 'update' | 'keep';
  readonly removed: readonly FragmentRecord[];
}

/** Diagnostics for entries that a transaction rollback could not restore. */
export interface HostConfigRollbackResult {
  readonly unresolved: readonly string[];
}

// ---- repository scope (#2854) ---------------------------------------------

/** The gate of one repository ledger: whole files that rh writes inside a worktree, outside the user ledger. */
export interface HostConfigRepositoryGate {
  /** As `HostConfigGate.writePaths`, for files inside the worktree only. */
  writePaths(writes: readonly HostConfigPathWrite[]): readonly string[];
  /**
   * Create each missing directory and its missing ancestors; the ledger lists
   * them before the `mkdir`, so a revert or rollback removes them when empty.
   * Returns the directories that it created.
   */
  createDirectories(directories: readonly string[]): readonly string[];
  /** As `HostConfigGate.revertPaths`, over the records of this repository ledger. */
  revertPaths(paths: readonly string[], options?: Pick<WholePathRevertOptions, 'directories'>): readonly HostConfigRevertEntry[];
}

/** What the repository scope adds to a whole-path write: the worktree, its target rule and its staging. */
export interface HostConfigRepositoryScope {
  /** The worktree root, links followed. */
  readonly worktree: string;
  /** Why rh may not write the target, or null; from the file system only. */
  readonly refusal: (target: string) => string | null;
  /** Where the bytes for one target wait before the rename; it checks the target again and throws when no safe place exists. */
  readonly stage: (target: string) => string;
  /** As `HostConfigPathOptions.transaction`: the run that keeps a preimage of each rh entry that it replaces. */
  readonly transaction?: string;
}

/** The file records of one repository ledger (#3080): today only the `.git/info/exclude` of the clone. */
export interface HostConfigRepositoryFileGate {
  apply(changes: readonly HostConfigFileChange[]): HostConfigApplyResult;
  adopt(path: string, adoption: HostConfigAdoption): 'adopted' | 'recorded';
  /** Revert every file record of the ledger; each target passes the admission again first. A dry run writes nothing. */
  revert(options?: { readonly dryRun?: boolean }): readonly HostConfigRevertEntry[];
  recorded(path: string): readonly FragmentRecord[];
}
