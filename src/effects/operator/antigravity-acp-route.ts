import {
  OPERATOR_SETTINGS_ANTIGRAVITY_ACP_INSTALL_ROUTE, OPERATOR_SETTINGS_ANTIGRAVITY_ACP_LOGIN_ROUTE,
  OPERATOR_SETTINGS_ANTIGRAVITY_ACP_PERMISSIONS_ROUTE, OPERATOR_SETTINGS_ANTIGRAVITY_ACP_TOOL_ACTIVITY_ROUTE,
  decodeAntigravityAcpInstallRequest, decodeAntigravityAcpInstallResponse,
  decodeAntigravityAcpLoginRequest, decodeAntigravityAcpLoginResponse,
  decodeAntigravityAcpPermissionsRequest, decodeAntigravityAcpPermissionsResponse, decodeAntigravityAcpStatus,
  decodeAntigravityAcpToolActivityRequest, decodeAntigravityAcpToolActivityResponse,
  type AntigravityAcpInstallResponse, type AntigravityAcpLoginResponse, type AntigravityAcpPermissionMode,
  type AntigravityAcpPermissionsResponse, type AntigravityAcpStatusV1,
  type AntigravityAcpToolActivityMode, type AntigravityAcpToolActivityResponse,
} from '../../core/operator/antigravity-acp';
import type { OperatorWriteRoute } from './write-channel';
import { OperatorWriteRefusal, operatorWriteError } from './write-run';

export interface OperatorAntigravityAcpAdapter {
  readStatus(): Promise<AntigravityAcpStatusV1>;
  installPackage(): Promise<AntigravityAcpInstallResponse | null>;
  setPermissionMode(mode: AntigravityAcpPermissionMode): Promise<AntigravityAcpPermissionsResponse>;
  setToolActivityMode(mode: AntigravityAcpToolActivityMode): Promise<AntigravityAcpToolActivityResponse>;
  launchLogin(space?: string): Promise<AntigravityAcpLoginResponse>;
}

function requireAdapter(adapter?: OperatorAntigravityAcpAdapter): OperatorAntigravityAcpAdapter {
  if (!adapter) throw new OperatorWriteRefusal(503, 'antigravity_acp_unavailable', 'Antigravity ACP settings are not configured.', 'Start the console with rh operator serve.');
  return adapter;
}

export async function readAntigravityAcpStatus(adapter?: OperatorAntigravityAcpAdapter): Promise<AntigravityAcpStatusV1> {
  return decodeAntigravityAcpStatus(await requireAdapter(adapter).readStatus());
}

export function antigravityAcpWriteRoutes(adapter?: OperatorAntigravityAcpAdapter): readonly OperatorWriteRoute[] {
  return [
    {
      id: 'settings_antigravity_acp_install', path: OPERATOR_SETTINGS_ANTIGRAVITY_ACP_INSTALL_ROUTE,
      decode(fields) {
        const input = decodeAntigravityAcpInstallRequest(fields);
        return {
          operation: 'settings_antigravity_acp_install', target: 'antigravity_acp', input,
          execute: async () => {
            const result = await requireAdapter(adapter).installPackage();
            if (result === null) {
              return { status: 502, body: { ...operatorWriteError('install_failed', 'Pi could not install or verify the Antigravity ACP provider.', 'Check the package status before retrying the install.') } };
            }
            return { status: 200, body: decodeAntigravityAcpInstallResponse(result) };
          },
        };
      },
    },
    {
      id: 'settings_antigravity_acp_permissions', path: OPERATOR_SETTINGS_ANTIGRAVITY_ACP_PERMISSIONS_ROUTE,
      decode(fields) {
        const input = decodeAntigravityAcpPermissionsRequest(fields);
        return {
          operation: 'settings_antigravity_acp_permissions', target: 'antigravity_acp', input,
          execute: async () => ({ status: 200, body: decodeAntigravityAcpPermissionsResponse(await requireAdapter(adapter).setPermissionMode(input.mode)) }),
        };
      },
    },
    {
      id: 'settings_antigravity_acp_tool_activity', path: OPERATOR_SETTINGS_ANTIGRAVITY_ACP_TOOL_ACTIVITY_ROUTE,
      decode(fields) {
        const input = decodeAntigravityAcpToolActivityRequest(fields);
        return {
          operation: 'settings_antigravity_acp_tool_activity', target: 'antigravity_acp', input,
          execute: async () => ({ status: 200, body: decodeAntigravityAcpToolActivityResponse(await requireAdapter(adapter).setToolActivityMode(input.mode)) }),
        };
      },
    },
    {
      id: 'settings_antigravity_acp_login', path: OPERATOR_SETTINGS_ANTIGRAVITY_ACP_LOGIN_ROUTE,
      decode(fields) {
        const input = decodeAntigravityAcpLoginRequest(fields);
        return {
          operation: 'settings_antigravity_acp_login', target: 'antigravity_acp', input,
          execute: async () => ({ status: 200, body: decodeAntigravityAcpLoginResponse(await requireAdapter(adapter).launchLogin(input.space)) }),
        };
      },
    },
  ];
}
