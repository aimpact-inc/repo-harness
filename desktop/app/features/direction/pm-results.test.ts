import { describe, expect, test } from "nsh/test";
import { pmResults } from "./pm-results";

const REPO = "https://github.com/owner/repo";

describe("what came of an answer", () => {
  test("an issue or a pull request stands once, and a press opens the last comment on it", () => {
    expect(pmResults([`${REPO}/issues/7`, `${REPO}/issues/7#issuecomment-1`, `${REPO}/issues/7#issuecomment-2`, `${REPO}/pull/12`, `${REPO}/issues/7#issuecomment-2`])).toEqual([
      { key: `${REPO}/issues/7`, kind: "issue", number: 7, href: `${REPO}/issues/7#issuecomment-2` },
      { key: `${REPO}/pull/12`, kind: "pull", number: 12, href: `${REPO}/pull/12` },
    ]);
    expect(pmResults([`${REPO}/issues/7#issuecomment-1`, `${REPO}/issues/7`])[0]!.href).toBe(`${REPO}/issues/7#issuecomment-1`);
  });

  test("a question and other words keep their place without an address", () => {
    expect(pmResults(["question:q1", "a saved record"])).toEqual([
      { key: "question:q1", kind: "question", number: null, href: null },
      { key: "a saved record", kind: "text", number: null, href: null },
    ]);
    expect(pmResults([])).toEqual([]);
  });
});
