import { decodePmBrainIdentity } from '../../core/board/pm-configuration';
import { renderJsonObjectUpdate } from '../../core/evidence/json-object-update';
import type { JsonValue } from '../../core/evidence/types';
import {
  decodePmDefaultBrainRequest, OPERATOR_PM_DEFAULT_BRAIN_APPLY_ROUTE, pmDefaultBrainRevision,
  type PmDefaultBrainRequest, type PmDefaultBrainResult, type PmDefaultBrainView,
} from '../../core/operator/pm-default-brain';
import { requireHome } from '../repo-harness-home';
import { isSeatContext } from '../board/supervisor-start';
import { GlobalConfigurationError, mutateGlobalConfiguration, readGlobalConfiguration } from '../configuration/global-configuration';
import { discoverPmBrainChoices, discoverPmBrainInventory } from './oar-pm-brain';
import { admitPmConfigurationChannel } from './pm-configuration-channel';
import { errorBody, sendJson, sendRefusal, type OperatorRead } from './http-helpers';
import { admitOperatorBody, type OperatorWriteRoute } from './write-channel';
import { OperatorWriteRefusal } from './write-run';
import type { OperatorErrorResponseV1 } from './server';

const SECTION = 'pm_default_brain';
const refuse = (status: number, code: string, message: string) => new OperatorWriteRefusal(status, code, message, 'Read the available PM Brains again before choosing.');
const owner = (env: NodeJS.ProcessEnv) => { if (isSeatContext(env)) throw refuse(403, 'owner_required', 'The default PM Brain is an owner choice.'); };
function view(config: Record<string, unknown>): PmDefaultBrainView {
  const brain = config[SECTION] === undefined ? null : decodePmBrainIdentity(config[SECTION]);
  if (config[SECTION] !== undefined && brain === null) throw refuse(409, 'config_invalid', 'The existing default PM Brain is invalid and was preserved.');
  return { brain, revision: pmDefaultBrainRevision(brain) };
}
export function readPmDefaultBrain(env: NodeJS.ProcessEnv): PmDefaultBrainView {
  owner(env);
  try { return view(readGlobalConfiguration(env).config); }
  catch (error) {
    if (error instanceof OperatorWriteRefusal) throw error;
    throw refuse(503, 'config_invalid', 'The local configuration could not be read.');
  }
}

type Discover = typeof discoverPmBrainChoices;
export async function applyPmDefaultBrain(request: PmDefaultBrainRequest, env: NodeJS.ProcessEnv, discover: Discover = discoverPmBrainChoices): Promise<PmDefaultBrainResult> {
  owner(env);
  if (decodePmDefaultBrainRequest(request) === null) throw refuse(400, 'invalid_request', 'Choose one valid default PM Brain.');
  const before = readPmDefaultBrain(env);
  if (before.revision !== request.expected_revision) throw refuse(409, 'revision_conflict', 'The default PM Brain changed after it was read.');
  const signal = AbortSignal.timeout(20_000);
  let choices;
  try { choices = await discover(requireHome(env), env, signal); }
  catch { throw refuse(503, 'brain_discovery_unavailable', 'The available PM Brains could not be read.'); }
  if (signal.aborted || !choices.some(choice => choice.harness === request.brain.harness && choice.model === request.brain.model)) {
    throw refuse(409, 'brain_unavailable', 'This PM Brain is not currently available.');
  }
  try {
    const written = mutateGlobalConfiguration(env, config => {
      const current = view(config);
      if (current.revision !== request.expected_revision) throw refuse(409, 'revision_conflict', 'The default PM Brain changed after it was read.');
      const revision = pmDefaultBrainRevision(request.brain);
      return { value: { brain: request.brain, revision }, ...(revision === current.revision ? {} : { config: { ...config, [SECTION]: request.brain } }) };
    }, { render: renderJsonObjectUpdate });
    return { ...written.value, changed: written.changed };
  } catch (error) {
    if (error instanceof OperatorWriteRefusal) throw error;
    if (error instanceof GlobalConfigurationError) throw refuse(error.code === 'revision_conflict' ? 409 : 503, error.code, 'The local configuration could not be changed.');
    throw error; // an uncertain write stays unknown in the existing audit runner
  }
}

export async function readPmDefaultBrainRoute(input: OperatorRead, token: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!admitPmConfigurationChannel(input)) return;
  const { request, response } = input;
  const admission = await admitOperatorBody({ request, token });
  if (!admission.ok) {
    const { status, body, close } = admission.reply;
    sendRefusal(request, response, status, body as unknown as OperatorErrorResponseV1, false, close ? { Connection: 'close' } : {});
    return;
  }
  const discover = Object.keys(admission.fields).join() === 'discover_brains' && admission.fields.discover_brains === true;
  if (!discover && Object.keys(admission.fields).length !== 0) {
    sendRefusal(request, response, 400, errorBody('invalid_body', 'Read the local default PM Brain or discover available Brains.', 'Check the request.'));
    return;
  }
  try {
    owner(env);
    const inventory = discover ? await discoverPmBrainInventory(requireHome(env), env, AbortSignal.timeout(20_000)) : {choices: [], runtimes: []};
    const settings = readPmDefaultBrain(env);
    if (!response.destroyed) sendJson(response, 200, { ...settings, ...inventory } as unknown as JsonValue);
  } catch (error) {
    const known = error instanceof OperatorWriteRefusal ? error : refuse(503, 'brain_discovery_unavailable', 'The available PM Brains could not be read.');
    if (!response.destroyed) sendRefusal(request, response, known.status, errorBody(known.code, known.message, known.next_action));
  }
}

export function pmDefaultBrainWriteRoute(env: NodeJS.ProcessEnv = process.env, discover: Discover = discoverPmBrainChoices): OperatorWriteRoute {
  return {
    id: 'pm_default_brain_apply', path: OPERATOR_PM_DEFAULT_BRAIN_APPLY_ROUTE,
    decode(fields) {
      const request = decodePmDefaultBrainRequest(fields);
      if (request === null) throw new Error('Invalid default PM Brain request');
      return { operation: 'pm_default_brain_apply', target: 'config', input: request as unknown as JsonValue,
        execute: async () => ({ status: 200, body: await applyPmDefaultBrain(request, env, discover) as unknown as JsonValue }),
      };
    },
  };
}
