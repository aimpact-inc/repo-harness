/**
 * The per-skill state vocabulary of the doctor skill projection check
 * (`skillProjectionState` in src/cli/commands/doctor.ts). The operator setup
 * decoder reads it in the browser, so this file has type imports only.
 */
import type { SkillSurfaceHost } from './catalog';

export const SKILL_PROJECTION_STATES = [
  'missing', 'dangling link', 'wrong link', 'ok link', 'invalid path type',
  'source missing', 'stale copy', 'unowned real directory', 'ok copy',
] as const;
export type SkillProjectionState = typeof SKILL_PROJECTION_STATES[number];

/** One per-skill judgment of a doctor skill check. Paths stay in the CLI text only. */
export interface SkillProjectionRow {
  readonly host: SkillSurfaceHost;
  readonly name: string;
  readonly state: SkillProjectionState;
  /** No problem for this skill: an ok state and no install ledger drift. */
  readonly ok: boolean;
}
