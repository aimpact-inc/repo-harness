/** What the app already knows about an issue or a pull request of the project. */
export interface WorkFact {
  /** Absent for work of this project whose title the app did not read. */
  readonly title?: string;
  readonly merged?: boolean;
  /** The issue that holds the whiteboard. */
  readonly board?: boolean;
}
export type WorkFacts = (result: PmResult) => WorkFact | null;

/** One thing that came of an answer. Keep every exact reference behind its card. */
export interface PmResult {
  readonly key: string;
  readonly kind: "pull" | "issue" | "question" | "text";
  readonly repository: string | null;
  readonly number: number | null;
  readonly href: string | null;
  readonly references: readonly string[];
}

const WORK = /^(https:\/\/github\.com\/([a-z0-9-]+\/[a-z0-9_.-]+)\/(issues|pull)\/([1-9]\d*))(#\S+)?$/iu;

/** GitHub's repository names are case insensitive. The exact original URL is retained separately. */
export function githubWorkKey(reference: string): string | null {
  return WORK.exec(reference)?.[1]?.toLowerCase() ?? null;
}

/** Project cache titles and states are never evidence about a different GitHub repository or kind. */
export function projectWorkFacts(
  issues: readonly { readonly url: string; readonly title: string }[],
  pulls: readonly { readonly url: string; readonly title: string; readonly state: string }[],
): WorkFacts {
  const exact = new Map<string, WorkFact>();
  for (const issue of issues) {
    const key = githubWorkKey(issue.url);
    if (key !== null && WORK.exec(issue.url)?.[3]?.toLowerCase() === "issues") exact.set(key, { title: issue.title });
  }
  for (const pull of pulls) {
    const key = githubWorkKey(pull.url);
    if (key !== null && WORK.exec(pull.url)?.[3]?.toLowerCase() === "pull") exact.set(key, { title: pull.title, merged: pull.state === "merged" });
  }
  const own = new Set([...issues, ...pulls].map(({ url }) => WORK.exec(url)?.[2]?.toLowerCase()));
  return result => result.number === null ? null : exact.get(result.key) ?? (own.has(result.repository?.toLowerCase()) ? {} : null);
}

/** One card per entity. The primary link is a listed comment if any, not a claim of chronological order. */
export function pmResults(references: readonly string[]): readonly PmResult[] {
  const results = new Map<string, PmResult>();
  for (const reference of references) {
    const work = WORK.exec(reference);
    if (work === null) {
      results.set(reference, { key: reference, kind: reference.startsWith("question:") ? "question" : "text", repository: null, number: null, href: null, references: [reference] });
      continue;
    }
    const [, target, repository, path, number, comment] = work;
    const key = target!.toLowerCase(), prior = results.get(key);
    const href = comment === undefined ? prior?.href ?? reference : reference;
    const exact = [...new Set([...(prior?.references ?? []), reference])];
    results.set(key, { key, kind: path!.toLowerCase() === "pull" ? "pull" : "issue", repository: repository!, number: Number(number), href, references: exact });
  }
  return [...results.values()];
}
