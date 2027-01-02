/** What the app already knows about an issue or a pull request of the project. */
export interface WorkFact {
  readonly title: string;
  readonly merged?: boolean;
  /** The issue that holds the whiteboard. */
  readonly board?: boolean;
}
export type WorkFacts = (number: number) => WorkFact | null;

/** One thing that came of an answer. */
export interface PmResult {
  readonly key: string;
  readonly kind: "pull" | "issue" | "question" | "text";
  readonly number: number | null;
  readonly href: string | null;
}

const WORK = /^(https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/(issues|pull)\/([1-9]\d*))(#\S+)?$/iu;

/** The references of an answer as things to recognise. An issue or a pull request stands once, and opens where the answer wrote last. */
export function pmResults(references: readonly string[]): readonly PmResult[] {
  const results = new Map<string, PmResult>();
  for (const reference of references) {
    const work = WORK.exec(reference);
    if (work === null) {
      results.set(reference, { key: reference, kind: reference.startsWith("question:") ? "question" : "text", number: null, href: null });
      continue;
    }
    const [, target, path, number, comment] = work;
    const key = target!.toLowerCase();
    const href = comment === undefined ? results.get(key)?.href ?? reference : reference;
    results.set(key, { key, kind: path!.toLowerCase() === "pull" ? "pull" : "issue", number: Number(number), href });
  }
  return [...results.values()];
}
