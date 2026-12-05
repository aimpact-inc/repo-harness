import { getJson } from "../../api/client";
import { postDecodedWrite, type OperatorWriteAnswer } from "../../api/write-result";
import type { RoutingClass } from "../../contracts/src/core/board/seats-settings";
import { RULES_PROMOTE_KIND } from "../../contracts/src/core/ci/rule-prompt";
import {
  decodeRulesSnapshot,
  RULES_UNAVAILABLE_REASONS,
  type RulesSnapshotV1,
  type RulesUnavailableReason,
} from "../../contracts/src/core/operator/rules";

export type RulesReason = RulesUnavailableReason | "unreachable";

export type RulesRead =
  | { readonly state: "ok"; readonly snapshot: RulesSnapshotV1 }
  | { readonly state: "unavailable"; readonly reason: RulesReason }
  | { readonly state: "refused"; readonly code: string; readonly message: string };

export async function fetchRulesSnapshot(
  origin: string,
  repositoryId: string,
  signalAbort?: AbortSignal,
): Promise<RulesRead> {
  const answer = await getJson<unknown>(
    origin,
    `/api/v1/repositories/${encodeURIComponent(repositoryId)}/rules`,
    undefined,
    signalAbort,
  );
  if (!answer.ok) {
    if (answer.status === 0 || answer.code === "network_error") {
      return { state: "unavailable", reason: "unreachable" };
    }
    return (RULES_UNAVAILABLE_REASONS as readonly string[]).includes(answer.code)
      ? { state: "unavailable", reason: answer.code as RulesUnavailableReason }
      : { state: "refused", code: answer.code, message: answer.message };
  }
  try {
    return { state: "ok", snapshot: decodeRulesSnapshot(answer.data) };
  } catch {
    return { state: "unavailable", reason: "rules_invalid" };
  }
}

export interface RulesPromotionV1 {
  readonly candidate_id: string;
  readonly issue: number;
  readonly url: string;
  readonly steps: {
    readonly issue: "created" | "found";
    readonly label: "added" | "present";
    readonly sub_issue: "linked" | "present";
  };
}

export interface RulesPromoteBody {
  readonly request_id: string;
  readonly candidate_id: string;
  readonly route: RoutingClass;
  readonly ledger_blob: string;
  readonly prompt: string;
}

export interface RulesReconcileBody {
  readonly request_id: string;
  readonly candidate_id: string;
}

export type RulesPromotionWrite = OperatorWriteAnswer<RulesPromotionV1>;

const ISSUE_URL =
  /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/[1-9][0-9]*$/u;
const keysOf = (value: unknown): string =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.keys(value).sort().join()
    : "";

function decodePromotion(candidateId: string) {
  return (value: unknown): RulesPromotionV1 => {
    const row = value as Record<string, unknown>;
    const steps = row?.steps as Record<string, unknown> | undefined;
    if (
      keysOf(value) !==
        "candidate_id,issue,kind,parent,prompt_sha256,protocol,steps,url" ||
      keysOf(steps) !== "issue,label,sub_issue" ||
      row.kind !== RULES_PROMOTE_KIND ||
      row.protocol !== 1 ||
      row.candidate_id !== candidateId ||
      !Number.isSafeInteger(row.issue) ||
      (row.issue as number) <= 0 ||
      typeof row.url !== "string" ||
      !ISSUE_URL.test(row.url) ||
      !["created", "found"].includes(steps!.issue as string) ||
      !["added", "present"].includes(steps!.label as string) ||
      !["linked", "present"].includes(steps!.sub_issue as string)
    ) {
      throw new Error("rules promotion answer invalid");
    }
    return {
      candidate_id: candidateId,
      issue: row.issue as number,
      url: row.url,
      steps: steps as unknown as RulesPromotionV1["steps"],
    };
  };
}

const promotionsPath = (repositoryId: string) =>
  `/api/v1/repositories/${encodeURIComponent(repositoryId)}/rules/promotions`;

export const postRulesPromote = (
  repositoryId: string,
  body: RulesPromoteBody,
): Promise<RulesPromotionWrite> =>
  postDecodedWrite(
    promotionsPath(repositoryId),
    body as unknown as Record<string, unknown>,
    decodePromotion(body.candidate_id),
    body.request_id,
  );

export const postRulesReconcile = (
  repositoryId: string,
  body: RulesReconcileBody,
): Promise<RulesPromotionWrite> =>
  postDecodedWrite(
    `${promotionsPath(repositoryId)}/reconcile`,
    body as unknown as Record<string, unknown>,
    decodePromotion(body.candidate_id),
    body.request_id,
  );
