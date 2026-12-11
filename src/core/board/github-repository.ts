/** The one GitHub `owner/name` grammar. Pure and import-free so browser bundles and collectors share one authority. */
export const GITHUB_OWNER_PATTERN = '[A-Za-z0-9-]{1,39}';
export const GITHUB_NAME_PATTERN = '[A-Za-z0-9._-]{1,100}';

export const GITHUB_REPOSITORY = new RegExp(`^${GITHUB_OWNER_PATTERN}/${GITHUB_NAME_PATTERN}$`, 'u');

/** An issue named by `--parent`: `repository` is null for a bare number, which names an issue of the current repository. */
export interface IssueRefV1 {
  readonly repository: string | null;
  readonly number: number;
}

const ISSUE_REF = new RegExp(`^(?:(${GITHUB_OWNER_PATTERN}/${GITHUB_NAME_PATTERN})#)?([1-9][0-9]*)$`, 'u');

/** `<n>` or `<owner>/<repo>#<n>`; null for any other text. */
export function parseIssueRef(text: string): IssueRefV1 | null {
  const match = ISSUE_REF.exec(text);
  if (match === null) return null;
  const number = Number(match[2]);
  if (!Number.isSafeInteger(number)) return null;
  return { repository: match[1] ?? null, number };
}

export function formatIssueRef(ref: IssueRefV1): string {
  return ref.repository === null ? `#${ref.number}` : `${ref.repository}#${ref.number}`;
}
