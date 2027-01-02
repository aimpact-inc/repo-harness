import type { BbsWaitV1 } from "@rh/core/board/bbs";
import { t, type OperatorMessageKey } from "../../i18n";

// The words of one owner wait. Home uses the same words for the same wait.

type WaitFacts = Pick<BbsWaitV1, "category" | "target_kind" | "target_number">;

const WORDS: Readonly<Record<BbsWaitV1["category"], "answer" | "risk" | "scope" | "release" | "deploy" | "hold">> = {
  ordinary: "answer",
  owner_question: "answer",
  i1: "risk",
  i2: "risk",
  high_security_uncertain: "risk",
  wider_scope: "scope",
  release: "release",
  release_set_go: "release",
  deployment: "deploy",
  deployment_request: "deploy",
  blocking_hold: "hold",
};

export function waitItem(wait: WaitFacts): string {
  if (wait.target_number === null) return t("home.item.repository");
  return wait.target_kind === "pull_request" ? `PR #${wait.target_number}` : `#${wait.target_number}`;
}

/** What waits, for example "#4350 has a question". */
export const waitPhrase = (wait: WaitFacts): string => t(`home.wait.${wait.category}`, { item: waitItem(wait) });

/** The decision to review in the actual project, without inventing a native-session target. */
export const waitDecisionWords = (wait: WaitFacts): string =>
  t(`home.decision.${WORDS[wait.category]}` as OperatorMessageKey, { item: waitItem(wait) });
