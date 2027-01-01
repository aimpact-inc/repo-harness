import { isRecord } from '../evidence/is-record';
import { sha256Prefixed } from '../evidence/sha256';
import { GITHUB_REPOSITORY } from './github-repository';

/** A confirmed owner edit to a canonical goal, not a new owner-authored message or work authorization. */
export interface PmGoalInput {
  readonly source: 'goal';
  readonly board_issue: number;
  readonly report: string;
  readonly goal_sha256: string;
}
export const goalFingerprint = (sentence: string) => sha256Prefixed(sentence);

export function decodePmGoalInput(value: unknown): PmGoalInput | null {
  if (!isRecord(value) || Object.keys(value).sort().join() !== 'board_issue,goal_sha256,report,source'
    || value.source !== 'goal' || typeof value.board_issue !== 'number' || !Number.isSafeInteger(value.board_issue) || value.board_issue < 1
    || typeof value.goal_sha256 !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(value.goal_sha256)
    || typeof value.report !== 'string' || value.report.length > 512) return null;
  const report = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/([1-9][0-9]*)#issuecomment-([1-9][0-9]*)$/u.exec(value.report);
  if (!report || !GITHUB_REPOSITORY.test(report[1]!) || report[2] !== String(value.board_issue)) return null;
  return { source:'goal', board_issue:value.board_issue, report:value.report, goal_sha256:value.goal_sha256 };
}

export function goalSourceMatchesProject(goal: PmGoalInput, github: string): boolean {
  return GITHUB_REPOSITORY.test(github) && goal.report.startsWith(`https://github.com/${github}/issues/${goal.board_issue}#issuecomment-`);
}
