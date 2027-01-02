import { describe, expect, test } from "nsh/test";
import { githubWorkKey, pmResults, projectWorkFacts } from "./pm-results";

const REPO = "https://github.com/owner/repo";
const FOREIGN = "https://github.com/another/project";

describe("what came of an answer", () => {
  test("one card keeps every distinct exact reference and a primary comment link", () => {
    const issue = `${REPO}/issues/7`, first = `${issue}#issuecomment-1`, second = `${issue}#issuecomment-2`;
    expect(pmResults([issue, first, second, `${REPO}/pull/12`, second])).toEqual([
      { key: issue, kind: "issue", repository: "owner/repo", number: 7, href: second, references: [issue, first, second] },
      { key: `${REPO}/pull/12`, kind: "pull", repository: "owner/repo", number: 12, href: `${REPO}/pull/12`, references: [`${REPO}/pull/12`] },
    ]);
    expect(pmResults([first, issue])[0]!.href).toBe(first);
  });

  test("a title or merged state requires the same verified repository, work kind and number", () => {
    const facts = projectWorkFacts([{ url: `${REPO}/issues/7`, title: "Own issue" }], [
      { url: `${REPO}/pull/12`, title: "Own merged pull", state: "merged" },
    ]);
    const results = pmResults([`${REPO}/issues/7#issuecomment-1`, `${REPO}/pull/12`, `${FOREIGN}/issues/7`, `${FOREIGN}/pull/12`, `${REPO}/issues/12`]);
    expect(results.map(facts)).toEqual([{ title: "Own issue" }, { title: "Own merged pull", merged: true }, null, null, null]);
    expect(githubWorkKey(`${REPO}/issues/41#issuecomment-2`)).toBe(`${REPO}/issues/41`);
    expect(githubWorkKey(`${FOREIGN}/issues/41#issuecomment-2`)).not.toBe(githubWorkKey(`${REPO}/issues/41`));
    expect(githubWorkKey("https://github.com/OWNER/REPO/pull/12")).toBe(`${REPO}/pull/12`);
    expect(projectWorkFacts([], [])(results[0]!)).toBeNull();
  });

  test("a question keeps its exact ID and other words keep their place without an address", () => {
    expect(pmResults(["question:q1", "question:q2", "a saved record"])).toEqual([
      { key: "question:q1", kind: "question", repository: null, number: null, href: null, references: ["question:q1"] },
      { key: "question:q2", kind: "question", repository: null, number: null, href: null, references: ["question:q2"] },
      { key: "a saved record", kind: "text", repository: null, number: null, href: null, references: ["a saved record"] },
    ]);
    expect(pmResults([])).toEqual([]);
  });
});
