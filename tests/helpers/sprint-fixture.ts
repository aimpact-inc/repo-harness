import { createHash } from 'crypto';

const FIXTURE_ID_DOMAIN = 'repo-harness-fixture-task-id';

/**
 * A stable, valid 64-hex task id for one fixture label. Tests need the same id
 * on every run; this is a test-only convenience and no product code may derive
 * an identity this way.
 */
export function fixtureTaskId(taskCell: string): string {
  return createHash('sha256').update(`${FIXTURE_ID_DOMAIN}\0${taskCell}`, 'utf-8').digest('hex');
}
