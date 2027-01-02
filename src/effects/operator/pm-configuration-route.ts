import { discoverPmBrainChoices } from "./oar-pm-brain";
import { decodeProjectPmSettingsRequest } from '../../core/board/pm-configuration';
import type { JsonValue } from '../../core/evidence/types';
import { OPERATOR_PM_CONFIGURATION_APPLY_ROUTE, OPERATOR_PM_CONFIGURATION_READ_ROUTE } from '../../core/operator/pm-configuration';
import { applyProjectPmSettings, readProjectPmSettings, observeProjectPmSettings, PmConfigurationError, type PmConfigurationAuthority } from '../board/pm-configuration';
import { errorBody, rejectQuery, sendJson, sendRefusal, type OperatorRead } from './http-helpers';
import { admitOperatorBody, type OperatorWriteRoute } from './write-channel';
import { OperatorWriteRefusal } from './write-run';
import type { OperatorErrorResponseV1 } from './server';

function refusal(error: unknown): OperatorWriteRefusal | null {
  if (!(error instanceof PmConfigurationError) || error.code === 'write_unknown') return null;
  const status = error.code === 'owner_required' ? 403 : error.code === 'invalid_request' ? 400
    : error.code === 'revision_conflict' || error.code === 'pm_identity_conflict' || error.code === 'config_binding_mismatch' ? 409 : 503;
  // Never send exception details or filesystem paths through this read/write channel.
  const next = error.code === 'revision_conflict' ? 'Read the current project configuration again before changing it.'
    : 'Check the selected registered project and its valid PM configuration before trying again.';
  return new OperatorWriteRefusal(status, error.code, 'The project PM configuration request was refused.', next);
}

/** Same native-only boundary as the PM Thread; the token remains in the host. */
export function admitPmConfigurationChannel(input: OperatorRead): boolean {
  if (input.request.headers.origin !== undefined || input.request.headers['sec-fetch-site'] !== undefined) {
    sendRefusal(input.request, input.response, 403, errorBody('origin_not_allowed', 'Only the native desktop channel can configure the PM.', 'Use the desktop app.'));
    return false;
  }
  return !rejectQuery(input, 'PM configuration takes no query parameters.', 'Remove query parameters.');
}

export async function readPmConfiguration(input: OperatorRead, token: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const {request, response, url} = input;
  if (!admitPmConfigurationChannel(input)) return;
  const admission = await admitOperatorBody({request, token});
  if (!admission.ok) {
    const { status, body, close } = admission.reply;
    sendRefusal(request, response, status, body as unknown as OperatorErrorResponseV1, false, close ? {Connection: 'close'} : {});
    return;
  }
  const id = OPERATOR_PM_CONFIGURATION_READ_ROUTE.exec(url.pathname)?.[1];
  const discover = Object.keys(admission.fields).join() === 'discover_brains' && admission.fields.discover_brains === true;
  if (!id || (Object.keys(admission.fields).length !== 0 && !discover)) {
    sendRefusal(request, response, 400, errorBody('invalid_body', 'The PM configuration read takes an empty object or a request to discover available Brains.', 'Check the selected project.'));
    return;
  }
  try {
    const signal = AbortSignal.timeout(20_000);
    if (discover) {
      const found = await observeProjectPmSettings(id, env, signal, cwd => discoverPmBrainChoices(cwd, env, signal));
      if (!response.destroyed) sendJson(response, 200, { settings: found.settings, choices: found.observation } as unknown as JsonValue);
    } else {
      const settings = await readProjectPmSettings(id, env, signal);
      if (!response.destroyed) sendJson(response, 200, settings as unknown as JsonValue);
    }
  } catch (error) {
    const known = refusal(error);
    if (!response.destroyed) sendRefusal(request, response, known?.status ?? 503, errorBody(known?.code ?? 'pm_configuration_unavailable',
      known?.message ?? 'The project PM configuration could not be read.', known?.next_action ?? 'Read the selected project again.'));
  }
}

export function pmConfigurationWriteRoute(env: NodeJS.ProcessEnv = process.env, authority?: PmConfigurationAuthority): OperatorWriteRoute {
  return {
    id: 'pm_configuration_apply', path: OPERATOR_PM_CONFIGURATION_APPLY_ROUTE,
    decode(fields, params) {
      const settings = decodeProjectPmSettingsRequest(fields);
      if (settings === null) throw new Error('Invalid PM configuration request');
      const id = params[0]!;
      return { operation: 'pm_configuration_apply', target: `pm_configuration:${id}`, input: settings as unknown as JsonValue,
        execute: async () => {
          try {
            const result = await applyProjectPmSettings(id, settings, env, AbortSignal.timeout(20_000), authority);
            return { status: 200, body: result as unknown as JsonValue };
          } catch (error) {
            const known = refusal(error);
            if (known) throw known;
            // Once rename may have begun, use the existing audit runner's unknown outcome.
            throw new Error('pm_configuration_write_unknown');
          }
        },
      };
    },
  };
}
