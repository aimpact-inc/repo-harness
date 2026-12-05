import { OperatorHost } from "repo-harness-native";
import { getJson } from "../../api/client";
import {
  postDecodedWrite,
  type OperatorWriteAnswer,
} from "../../api/write-result";
import {
  OPERATOR_SETTINGS_ANTIGRAVITY_ACP_PATH,
  decodeAntigravityAcpInstallResponse,
  decodeAntigravityAcpLoginResponse,
  decodeAntigravityAcpPermissionsResponse,
  decodeAntigravityAcpStatus,
  decodeAntigravityAcpToolActivityResponse,
  type AntigravityAcpInstallResponse,
  type AntigravityAcpLoginResponse,
  type AntigravityAcpPermissionMode,
  type AntigravityAcpPermissionsResponse,
  type AntigravityAcpStatusV1,
  type AntigravityAcpToolActivityMode,
  type AntigravityAcpToolActivityResponse,
} from "../../contracts/src/core/operator/antigravity-acp";

export type AcpReadError = "unreachable" | "unavailable" | "invalid";
export type AcpStatusRead =
  | { readonly state: "ok"; readonly status: AntigravityAcpStatusV1 }
  | { readonly state: AcpReadError };

export async function fetchAntigravityAcpStatus(
  origin: string,
  signal?: AbortSignal,
): Promise<AcpStatusRead> {
  const answer = await getJson<unknown>(
    origin,
    OPERATOR_SETTINGS_ANTIGRAVITY_ACP_PATH,
    undefined,
    signal,
  );
  if (!answer.ok) {
    if (answer.status === 0 || answer.code === "network_error") {
      return { state: "unreachable" };
    }
    return { state: "unavailable" };
  }
  try {
    return { state: "ok", status: decodeAntigravityAcpStatus(answer.data) };
  } catch {
    return { state: "invalid" };
  }
}

export type AcpAction =
  | { readonly operation: "install" | "login" }
  | { readonly operation: "permissions"; readonly mode: AntigravityAcpPermissionMode }
  | { readonly operation: "tool_activity"; readonly mode: AntigravityAcpToolActivityMode };

export type AcpActionResponse =
  | AntigravityAcpInstallResponse
  | AntigravityAcpPermissionsResponse
  | AntigravityAcpToolActivityResponse
  | AntigravityAcpLoginResponse;

export type AcpActionAnswer = OperatorWriteAnswer<AcpActionResponse>;

export const ACP_RETRY_SAME_REQUEST = new Set([
  "busy",
  "audit_unavailable",
  "body_timeout",
  "reconcile_required",
]);

export function sendAcpAction(
  action: AcpAction,
  requestId?: string,
): Promise<AcpActionAnswer> {
  const rid = requestId ?? OperatorHost.randomUuid();
  switch (action.operation) {
    case "install":
      return postDecodedWrite(
        `${OPERATOR_SETTINGS_ANTIGRAVITY_ACP_PATH}/install`,
        {},
        decodeAntigravityAcpInstallResponse,
        rid,
      );
    case "login":
      return postDecodedWrite(
        `${OPERATOR_SETTINGS_ANTIGRAVITY_ACP_PATH}/login`,
        {},
        decodeAntigravityAcpLoginResponse,
        rid,
      );
    case "permissions":
      return postDecodedWrite(
        `${OPERATOR_SETTINGS_ANTIGRAVITY_ACP_PATH}/permissions`,
        { mode: action.mode },
        decodeAntigravityAcpPermissionsResponse,
        rid,
      );
    case "tool_activity":
      return postDecodedWrite(
        `${OPERATOR_SETTINGS_ANTIGRAVITY_ACP_PATH}/tool-activity`,
        { mode: action.mode },
        decodeAntigravityAcpToolActivityResponse,
        rid,
      );
  }
}
