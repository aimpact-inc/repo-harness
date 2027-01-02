import { unavailableSetupSnapshot } from '../../core/setup/decode';
import type { SetupSnapshotV4 } from '../../core/setup/types';
import type { BotAccessCacheV1 } from './bot-access';
import { decodeBotAccessSnapshot } from '../../core/operator/bot-access';
import { decodeQuotaReport, OPERATOR_QUOTA_PATH } from '../../core/board/seats-dispatch/quota';
import { readQuotaReport } from '../board/quota';
import { machineNameOf, OPERATOR_MACHINE_LOAD_ROUTE, OPERATOR_MACHINES_PATH } from '../../core/operator/machines';
import { createOperatorMachinesReader } from './machines';
import { type OperatorRead, rejectQuery, errorBody, sendJson, sendRefusal } from './http-helpers';
import { AGENTS_CONFIGURATION_FAILURES, OPERATOR_SETTINGS_AGENTS_PATH, readAgentsSettings } from './agents-settings-route';
import { OPERATOR_REPORT_LANGUAGE_PATH, OPERATOR_DOCUMENTATION_LANGUAGE_ROUTE, requireLanguageSettings, readDocumentationLanguage } from './language-settings-route';
import { OPERATOR_PROJECT_PROFILE_ROUTE, readRepositoryProjectProfile } from './project-profile-route';
import { OperatorWriteRefusal } from './write-run';
import type { EnvironmentChatHost } from './environment-chat-host';
import { ENVIRONMENT_CHAT_REFUSALS, OPERATOR_ENVIRONMENT_CHAT_SESSION_ROUTE } from './environment-chat-route';
import { OPERATOR_SETTINGS_SEATS_PATH, OPERATOR_SETTINGS_SEAT_OVERRIDES_PATH, SEATS_CONFIGURATION_FAILURES, readSeatOverridesSettings, readSeatsSettings } from './seats-settings-route';
import { SeatsConfigurationError, readSeatsConfigurationAsync } from '../board/seats-dispatch/seats-configuration';
import { AgentsConfigurationError } from '../configuration/agents-configuration';
import type { AgentRuntimesCacheV1 } from '../../core/board/seats-dispatch/agents-settings';
import type { OperatorServerOptions } from './server';

export const OPERATOR_SETUP_PATH = '/api/v1/setup' as const;
export const OPERATOR_BOT_ACCESS_PATH = '/api/v1/bot-access' as const;

function refuseSeatRead({ request, response, headOnly }: OperatorRead, error: unknown): void {
  if (!(error instanceof SeatsConfigurationError)) throw error;
  const refusal = SEATS_CONFIGURATION_FAILURES[error.code];
  sendRefusal(request, response, refusal.status, errorBody(error.code, error.message, refusal.next_action), headOnly);
}

export function createEnvironmentRead(
  options: Pick<OperatorServerOptions, 'read_quota' | 'env' | 'language_settings'>,
  readSetupCache: () => SetupSnapshotV4,
  readAgentRuntimes: () => AgentRuntimesCacheV1,
  readBotAccess: () => BotAccessCacheV1,
  environmentChatHost: () => EnvironmentChatHost,
  isClosed: () => boolean,
) {
  let quotaBusy = false;
  const machines = createOperatorMachinesReader(options.env ?? process.env);
  return async (read: OperatorRead): Promise<boolean> => {
    const { request, response, headOnly, url } = read;
    const { pathname } = url;
    if (pathname === OPERATOR_SETUP_PATH) {
      if (rejectQuery(read, 'Setup accepts no query selectors.')) return true;
      let setupSnapshot: SetupSnapshotV4;
      try {
        setupSnapshot = readSetupCache();
      } catch {
        setupSnapshot = unavailableSetupSnapshot('setup_check_invalid');
      }
      sendJson(response, 200, setupSnapshot, headOnly);
      return true;
    }

    const environmentChatSession = OPERATOR_ENVIRONMENT_CHAT_SESSION_ROUTE.exec(pathname);
    if (environmentChatSession !== null) {
      if (rejectQuery(read, 'The environment chat view accepts no query selectors.')) return true;
      if (isClosed()) {
        const refusal = ENVIRONMENT_CHAT_REFUSALS.runtime_unavailable;
        sendRefusal(request, response, refusal.status, errorBody('runtime_unavailable', refusal.message, refusal.next_action), headOnly);
        return true;
      }
      const view = environmentChatHost().view(environmentChatSession[1]!);
      if (view === null) {
        const refusal = ENVIRONMENT_CHAT_REFUSALS.session_not_found;
        sendRefusal(request, response, refusal.status, errorBody('session_not_found', refusal.message, refusal.next_action), headOnly);
        return true;
      }
      sendJson(response, 200, view, headOnly);
      return true;
    }

    const documentationLanguage = OPERATOR_DOCUMENTATION_LANGUAGE_ROUTE.exec(pathname);
    const projectProfile = OPERATOR_PROJECT_PROFILE_ROUTE.exec(pathname);
    if (pathname === OPERATOR_REPORT_LANGUAGE_PATH || documentationLanguage !== null || projectProfile !== null) {
      if (rejectQuery(read, 'Language and repository settings accept no query selectors.')) return true;
      try {
        sendJson(response, 200, projectProfile !== null ? readRepositoryProjectProfile(projectProfile[1]!, options.env)
          : documentationLanguage !== null ? readDocumentationLanguage(documentationLanguage[1]!, options.env)
          : requireLanguageSettings(options.language_settings).readReportingLanguage(), headOnly);
      } catch (error) {
        if (!(error instanceof OperatorWriteRefusal)) throw error;
        sendRefusal(request, response, error.status, errorBody(error.code, error.message, error.next_action), headOnly);
      }
      return true;
    }

    if (pathname === OPERATOR_SETTINGS_AGENTS_PATH) {
      if (rejectQuery(read, 'Agent settings accept no query selectors.')) return true;
      try {
        sendJson(response, 200, readAgentsSettings(readAgentRuntimes, options.env), headOnly);
      } catch (error) {
        if (!(error instanceof AgentsConfigurationError)) throw error;
        sendRefusal(request, response, AGENTS_CONFIGURATION_FAILURES[error.code].status,
          errorBody(error.code, error.message, AGENTS_CONFIGURATION_FAILURES[error.code].next_action), headOnly);
      }
      return true;
    }

    const machineLoad = OPERATOR_MACHINE_LOAD_ROUTE.exec(pathname);
    if (pathname === OPERATOR_MACHINES_PATH || machineLoad !== null) {
      if (rejectQuery(read, 'Machines accepts no query selectors.')) return true;
      const name = machineLoad === null ? null : machineNameOf(machineLoad[1]!);
      if (machineLoad !== null && name === null) {
        sendRefusal(request, response, 400, errorBody('invalid_request', 'This is not a name of a Herdr machine.'), headOnly);
        return true;
      }
      sendJson(response, 200, await (name === null ? machines.report() : machines.load(name)), headOnly);
      return true;
    }

    if (pathname === OPERATOR_QUOTA_PATH) {
      if (rejectQuery(read, 'Quota accepts no query selectors.')) return true;
      if (quotaBusy) {
        sendRefusal(request, response, 503, errorBody('quota_busy', 'A quota read is in progress.'), headOnly);
        return true;
      }
      quotaBusy = true;
      try {
        // The seat configuration also determines the exhaustion threshold reported by quota.
        const env = options.env ?? process.env;
        const seatsConfiguration = await readSeatsConfigurationAsync(env);
        const exhaustion = seatsConfiguration.seats.routing.exhausted_at_or_above_used;
        // The sidebar always shows Antigravity, also when no seat uses it.
        const value = await (options.read_quota ?? (() => readQuotaReport(env, exhaustion, { seatsConfiguration, extraAccounts: ['agy_gemini'] })))();
        let report;
        try { report = decodeQuotaReport(value); } catch {
          sendRefusal(request, response, 502, errorBody('quota_invalid', 'The quota report failed validation.'), headOnly);
          return true;
        }
        sendJson(response, 200, report, headOnly);
      } catch (error) {
        refuseSeatRead(read, error);
      } finally { quotaBusy = false; }
      return true;
    }

    if (pathname === OPERATOR_SETTINGS_SEATS_PATH || pathname === OPERATOR_SETTINGS_SEAT_OVERRIDES_PATH) {
      const overrides = pathname === OPERATOR_SETTINGS_SEAT_OVERRIDES_PATH;
      if (rejectQuery(read, overrides ? 'Seat overrides accept no query selectors.' : 'Seat settings accept no query selectors.')) return true;
      try {
        const settings = overrides ? readSeatOverridesSettings(options.env) : await readSeatsSettings(options.env);
        sendJson(response, 200, settings, headOnly);
      } catch (error) {
        refuseSeatRead(read, error);
      }
      return true;
    }

    if (pathname === OPERATOR_BOT_ACCESS_PATH) {
      if (rejectQuery(read, 'Bot access accepts no query selectors.')) return true;
      const cache = readBotAccess();
      if (cache.state === 'pending') {
        sendRefusal(request, response, 503, errorBody('bot_access_pending', 'The first Bot access collection has not finished.', 'Retry in a few seconds.'), headOnly);
        return true;
      }
      if (cache.state === 'failed') {
        sendRefusal(request, response, 503, errorBody('bot_access_unavailable', 'Bot access is unavailable.', 'Restart `rh operator serve`.'), headOnly);
        return true;
      }
      let snapshot;
      try { snapshot = decodeBotAccessSnapshot(cache.snapshot); }
      catch {
        sendRefusal(request, response, 503, errorBody('bot_access_invalid', 'The Bot access snapshot failed validation.'), headOnly);
        return true;
      }
      sendJson(response, 200, snapshot, headOnly);
      return true;
    }
    return false;
  };
}
