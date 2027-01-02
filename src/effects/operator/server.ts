import { version as PACKAGE_VERSION } from '../../../package.json';
import { startDefaultRuntimeService, startRuntimeService } from './runtime-service';
import { startDevActivityCollector } from '../dev-activity/collector';
import { unavailableDevActivitySnapshot } from '../../core/dev-activity/decode';
import { architecturePullRequestsSource } from '../../core/dev-activity/architecture';
import type { DevActivitySnapshotV2 } from '../../core/dev-activity/types';
import { collectSetupSnapshot, runSetupProcess, startSetupCollector } from '../setup/collector';
import { decodeSetupSnapshot, unavailableSetupSnapshot } from '../../core/setup/decode';
import type { SetupSnapshotV3 } from '../../core/setup/types';
import { startBotAccessCollector, type BotAccessCacheV1 } from './bot-access';
import { startDocsCollector, type DocsRepositoryCache } from './docs-collector';
import { startTestsCollector, type TestsRepositoryCache } from './tests-collector';
import { startDirectionCollector, type DirectionRepositoryCache } from './direction-collector';
import { createDirectionRead, createFeatureTreeRead } from './direction-reads';
import { startFeatureTreeCollector, type FeatureTreeCache } from './feature-tree-collector';
import { OPERATOR_DIRECTION_ROUTE } from '../../core/operator/direction';
import { OPERATOR_FEATURE_TREE_ROUTE } from '../../core/operator/feature-tree-view';
import { startArchitectureMapCollector, type ArchitectureConstraintEvidence, type ArchitectureMapRepositoryCache } from './architecture-map-collector';
import { OPERATOR_ARCHITECTURE_MAP_ROUTE } from '../../core/operator/architecture-map';
import type { DocsRemoteMismatchV1 } from '../../core/operator/docs';
import { unavailableRuntimeOverlay, type RuntimeOverlay } from '../../core/operator/runtime-status';
import { ARCHITECTURE_FAILURES, type ArchitectureRequest, OPERATOR_ARCHITECTURE_HISTORY_ROUTE, OPERATOR_ARCHITECTURE_MODULES_ROUTE, OPERATOR_ARCHITECTURE_MODULE_ROUTE, OPERATOR_ARCHITECTURE_REFACTOR_ROUTE } from '../../core/operator/architecture';
import type { ContractDriftPacketV1, ProjectionExpectedSnapshotV1 } from 'archctx-contracts';
import type { ArchitectureDriftReadTarget, ArchitectureStewardHost, ArchitectureStewardRuntimePort } from './architecture-steward-host';
import type { GoverningAdrSummary } from '../../core/operator/architecture-steward';
import { architectureRepairsWriteRoute, OPERATOR_ARCHITECTURE_DRIFT_ROUTE, OPERATOR_ARCHITECTURE_REPAIR_VIEW_ROUTE, OPERATOR_ARCHITECTURE_REPAIRS_ROUTE } from './architecture-steward-route';
import type { ArchitectureDocsHost, ArchitectureDocsHostOptions, ArchitectureDocsRuntimePort } from './architecture-docs-host';
import { architectureDocsRunsWriteRoute, OPERATOR_ARCHITECTURE_DOCS_RUNS_ROUTE, OPERATOR_ARCHITECTURE_DOCS_RUN_VIEW_ROUTE, OPERATOR_ARCHITECTURE_DOCS_STATUS_ROUTE } from './architecture-docs-route';
import { OPERATOR_QUOTA_PATH } from '../../core/board/seats-dispatch/quota';
import { OPERATOR_MACHINE_LOAD_ROUTE, OPERATOR_MACHINES_PATH } from '../../core/operator/machines';
import { startBoardObserver, type BoardObserverOptions, type BoardObserverReads } from './board-observer';
import { startNotifyCollector, type NotifyCacheV1 } from './notify-collector';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { reapOrphanedProcessGroups } from '../process-group-registry';
import { OPERATOR_READ_ONLY_GIT_ENVIRONMENT } from '../git/execution-child-environment';
import { createBoundedTaskReadHandler, readOperatorTaskProcess, repositoryWorkerEnvironment } from './supervised-read-process';
import { assertCollectionOption, assertLoopbackHost, assertPort, errorBody, expectedRequestAuthority, OperatorServerError, OPERATOR_SERVICE_NAME, sendJson, sendRefusal } from './http-helpers';
import { createOperatorWriteToken, handleOperatorWrite, type OperatorWriteRoute } from './write-channel';
import { OPERATOR_SETTINGS_AGENTS_PATH, OPERATOR_SETTINGS_AGENTS_ROUTE, agentsSettingsWriteRoute } from './agents-settings-route';
import { OPERATOR_REPOSITORY_OPEN_ROUTE, OPERATOR_REPOSITORY_SETUP_ROUTE, repositoryOpenWriteRoute, repositorySetupWriteRoute } from './repository-open-route';
import { OPERATOR_REPORT_LANGUAGE_PATH, OPERATOR_REPORT_LANGUAGE_ROUTE, OPERATOR_DOCUMENTATION_LANGUAGE_ROUTE, reportingLanguageWriteRoute, documentationLanguageWriteRoute, type OperatorLanguageSettingsAdapter } from './language-settings-route';
import { OPERATOR_PM_CONFIGURATION_READ_ROUTE, OPERATOR_PM_CONFIGURATION_APPLY_ROUTE } from '../../core/operator/pm-configuration';
import { admitPmConfigurationChannel, pmConfigurationWriteRoute, readPmConfiguration } from './pm-configuration-route';
import { PROJECT_TOOLS_ROUTE } from '../../core/setup/project-tools';
import { createProjectToolsRead } from './project-tools-route';
import { OPERATOR_PROJECT_PROFILE_ROUTE, projectProfileWriteRoute } from './project-profile-route';
import { claudeEnvironmentChatRuntime, createEnvironmentChatHost, type EnvironmentChatHost, type EnvironmentChatRuntimePort } from './environment-chat-host';
import { OPERATOR_PM_UNKNOWN_PREVIEW_ROUTE,OPERATOR_PM_UNKNOWN_STATUS_ROUTE,OPERATOR_PM_UNKNOWN_DISPOSE_ROUTE, OPERATOR_PM_CHAT_ABORT_ROUTE, OPERATOR_PM_CHAT_MESSAGES_ROUTE, OPERATOR_PM_THREAD_READ_ROUTE, OPERATOR_PM_INPUT_STATUS_ROUTE, OPERATOR_PM_APPROVALS_READ_ROUTE, OPERATOR_PM_APPROVAL_DECIDE_ROUTE, OPERATOR_WHITEBOARD_GOAL_ROUTE } from '../../core/operator/pm-chat';
import { pmChatWriteRoutes, readPmThread, readPmApprovals, readPmUnknownDisposition, admitPmApprovalChannel } from './pm-chat-route';
import type { PmSupervisorClient } from './pm-supervisor-client';
import { createWhiteboardStore } from './whiteboard-store';
import { OPERATOR_ENVIRONMENT_CHAT_HISTORY_PATH, readEnvironmentChatHistory, OPERATOR_ENVIRONMENT_CHAT_ABORT_ROUTE, OPERATOR_ENVIRONMENT_CHAT_MESSAGES_ROUTE, OPERATOR_ENVIRONMENT_CHAT_SESSION_ROUTE, environmentChatAbortWriteRoute, environmentChatMessagesWriteRoute } from './environment-chat-route';
import type { EnvironmentChatToolPorts } from './environment-chat-tools';
import { sharedSettingsRefusal } from './global-cli';
import { readAgentsConfiguration } from '../configuration/agents-configuration';
import { readRepoHarnessRegistrySnapshot } from '../repo-registry';
import { OPERATOR_SETTINGS_SEATS_PATH, OPERATOR_SETTINGS_SEATS_ROUTE, OPERATOR_SETTINGS_SEAT_OVERRIDES_PATH, OPERATOR_SETTINGS_SEAT_OVERRIDES_REVOKE_ROUTE, OPERATOR_SETTINGS_SEAT_OVERRIDES_ROUTE, seatOverridesRevokeWriteRoute, seatOverridesWriteRoute, seatsSettingsWriteRoute } from './seats-settings-route';
import type { AgentRuntimesCacheV1 } from '../../core/board/seats-dispatch/agents-settings';
import { handleHomeRead, OPERATOR_RUNTIME_STATUS_PATH, OPERATOR_DEV_ACTIVITY_PATH, OPERATOR_REPOSITORIES_PATH } from './home-reads';
export { OPERATOR_RUNTIME_STATUS_PATH, OPERATOR_DEV_ACTIVITY_PATH, OPERATOR_REPOSITORIES_PATH };
import { handleArchitectureRead } from './architecture-reads';
import { createEnvironmentRead, OPERATOR_SETUP_PATH, OPERATOR_BOT_ACCESS_PATH } from './environment-reads';
export { OPERATOR_SETUP_PATH, OPERATOR_BOT_ACCESS_PATH };
import { createBoardDayCache } from './board-day-cache';
import { createProgressRead, OPERATOR_BOARD_DAY_ROUTE, OPERATOR_BOARD_ROUTE, OPERATOR_BOARD_PARENTS_ROUTE, OPERATOR_BOARD_SEATS_ROUTE } from './progress-reads';
export { OPERATOR_BOARD_DAY_ROUTE, OPERATOR_BOARD_ROUTE, OPERATOR_BOARD_PARENTS_ROUTE, OPERATOR_BOARD_SEATS_ROUTE };
import { createDocsRead, OPERATOR_DOCS_TREE_ROUTE, OPERATOR_DOCS_FILE_ROUTE } from './docs-reads';
export { OPERATOR_DOCS_TREE_ROUTE, OPERATOR_DOCS_FILE_ROUTE };
import { createPageRead, OPERATOR_PAGES_ROUTE, OPERATOR_PAGE_VERSION_ROUTE } from './page-reads';
export { OPERATOR_PAGES_ROUTE, OPERATOR_PAGE_VERSION_ROUTE };
import { createOperatorQuestions } from './question-cards';
import { createOperatorBbsHome, OPERATOR_HOME_BBS_PATH } from './bbs-home';
import {
  createOperatorConversationRoute, OPERATOR_CONVERSATION_CLOSE_PATH, OPERATOR_CONVERSATION_FEEDBACK_ROUTE,
  OPERATOR_CONVERSATION_FOCUS_ROUTE, OPERATOR_CONVERSATION_SHELL_END_ROUTE, OPERATOR_CONVERSATION_SHELL_OPEN_ROUTE,
  OPERATOR_CONVERSATION_READ_PATH, OPERATOR_CONVERSATION_OBSERVE_PATH,
} from './conversation-route';
import { OPERATOR_QUESTION_ANSWERS_ROUTE, OPERATOR_QUESTIONS_ROUTE } from '../../core/operator/questions';
export { OPERATOR_ARCHITECTURE_HISTORY_ROUTE, OPERATOR_ARCHITECTURE_MODULES_ROUTE, OPERATOR_ARCHITECTURE_MODULE_ROUTE, OPERATOR_ARCHITECTURE_REFACTOR_ROUTE } from '../../core/operator/architecture';
export { architectureStatus, OperatorServerError, OPERATOR_SERVICE_NAME } from './http-helpers';
export type { OperatorLanguageSettingsAdapter } from './language-settings-route';

export const OPERATOR_SERVER_PROTOCOL = 4 as const;

export const OPERATOR_HEALTH_PATH = '/healthz' as const;
export const OPERATOR_API_PATH_PREFIX = '/api' as const;

export interface OperatorRouteV1 {
  readonly id: string;
  readonly method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** The literal path, or the route regexp's source for a parameterized one. */
  readonly pattern: string;
  /** True only for a route that can change repository state. */
  readonly write: boolean;
}

/** The inventory and each handler share the same path constants. */
export const OPERATOR_ROUTES: readonly OperatorRouteV1[] = Object.freeze([
  Object.freeze({ id: 'health', method: 'GET', pattern: OPERATOR_HEALTH_PATH, write: false }),
  Object.freeze({ id: 'runtime_status', method: 'GET', pattern: OPERATOR_RUNTIME_STATUS_PATH, write: false }),
  Object.freeze({ id: 'dev_activity', method: 'GET', pattern: OPERATOR_DEV_ACTIVITY_PATH, write: false }),
  Object.freeze({ id: 'repositories', method: 'GET', pattern: OPERATOR_REPOSITORIES_PATH, write: false }),
  // A read on POST: the native write token proves the caller, and the body is exactly {}.
  Object.freeze({ id: 'home_bbs', method: 'POST', pattern: OPERATOR_HOME_BBS_PATH, write: false }),
  Object.freeze({ id: 'conversation_read', method: 'POST', pattern: OPERATOR_CONVERSATION_READ_PATH, write: false }),
  Object.freeze({ id: 'conversation_observe', method: 'POST', pattern: OPERATOR_CONVERSATION_OBSERVE_PATH, write: false }),
  Object.freeze({ id: 'conversation_close', method: 'POST', pattern: OPERATOR_CONVERSATION_CLOSE_PATH, write: false }),
  Object.freeze({ id: 'conversation_feedback', method: 'POST', pattern: OPERATOR_CONVERSATION_FEEDBACK_ROUTE.source, write: true }),
  Object.freeze({ id: 'conversation_focus', method: 'POST', pattern: OPERATOR_CONVERSATION_FOCUS_ROUTE.source, write: true }),
  Object.freeze({ id: 'conversation_shell_open', method: 'POST', pattern: OPERATOR_CONVERSATION_SHELL_OPEN_ROUTE.source, write: true }),
  Object.freeze({ id: 'conversation_shell_end', method: 'POST', pattern: OPERATOR_CONVERSATION_SHELL_END_ROUTE.source, write: true }),
  Object.freeze({ id: 'setup', method: 'GET', pattern: OPERATOR_SETUP_PATH, write: false }),
  Object.freeze({ id: 'project_tool_declarations', method: 'GET', pattern: PROJECT_TOOLS_ROUTE.source, write: false }),
  // The environment chat (G40): one OAR session that repairs the local agent environment with the served rh tools only.
  Object.freeze({ id: 'environment_chat_messages', method: 'POST', pattern: OPERATOR_ENVIRONMENT_CHAT_MESSAGES_ROUTE.source, write: true }),
  Object.freeze({ id: 'environment_chat_abort', method: 'POST', pattern: OPERATOR_ENVIRONMENT_CHAT_ABORT_ROUTE.source, write: true }),
  Object.freeze({ id: 'environment_chat_history', method: 'POST', pattern: OPERATOR_ENVIRONMENT_CHAT_HISTORY_PATH, write: false }),
  Object.freeze({ id: 'environment_chat', method: 'GET', pattern: OPERATOR_ENVIRONMENT_CHAT_SESSION_ROUTE.source, write: false }),
  Object.freeze({ id: 'bot_access', method: 'GET', pattern: OPERATOR_BOT_ACCESS_PATH, write: false }),
  Object.freeze({ id: 'board', method: 'GET', pattern: OPERATOR_BOARD_ROUTE.source, write: false }),
  Object.freeze({ id: 'board_day', method: 'GET', pattern: OPERATOR_BOARD_DAY_ROUTE.source, write: false }),
  Object.freeze({ id: 'board_seats', method: 'GET', pattern: OPERATOR_BOARD_SEATS_ROUTE.source, write: false }),
  Object.freeze({ id: 'board_parents', method: 'GET', pattern: OPERATOR_BOARD_PARENTS_ROUTE.source, write: false }),
  Object.freeze({ id: 'docs_tree', method: 'GET', pattern: OPERATOR_DOCS_TREE_ROUTE.source, write: false }),
  Object.freeze({ id: 'docs_file', method: 'GET', pattern: OPERATOR_DOCS_FILE_ROUTE.source, write: false }),
  Object.freeze({ id: 'direction', method: 'GET', pattern: OPERATOR_DIRECTION_ROUTE.source, write: false }),
  Object.freeze({ id: 'feature_tree', method: 'GET', pattern: OPERATOR_FEATURE_TREE_ROUTE.source, write: false }),
  // PM Thread admission, reads and exact stop belong to the one durable Supervisor.
  Object.freeze({ id: 'pm_thread_read', method: 'POST', pattern: OPERATOR_PM_THREAD_READ_ROUTE.source, write: false }),
  Object.freeze({ id: 'pm_input_status', method: 'POST', pattern: OPERATOR_PM_INPUT_STATUS_ROUTE.source, write: false }),
  Object.freeze({ id: 'pm_approvals_read', method: 'POST', pattern: OPERATOR_PM_APPROVALS_READ_ROUTE.source, write: false }),
  Object.freeze({ id: 'pm_unknown_preview', method: 'POST', pattern: OPERATOR_PM_UNKNOWN_PREVIEW_ROUTE.source, write: false }),
  Object.freeze({ id: 'pm_unknown_status', method: 'POST', pattern: OPERATOR_PM_UNKNOWN_STATUS_ROUTE.source, write: false }),
  Object.freeze({ id: 'pm_configuration_read', method: 'POST', pattern: OPERATOR_PM_CONFIGURATION_READ_ROUTE.source, write: false }),
  Object.freeze({ id: 'pm_configuration_apply', method: 'POST', pattern: OPERATOR_PM_CONFIGURATION_APPLY_ROUTE.source, write: true }),
  Object.freeze({ id: 'pm_chat_messages', method: 'POST', pattern: OPERATOR_PM_CHAT_MESSAGES_ROUTE.source, write: true }),
  Object.freeze({ id: 'pm_chat_abort', method: 'POST', pattern: OPERATOR_PM_CHAT_ABORT_ROUTE.source, write: true }),
  Object.freeze({ id: 'pm_unknown_dispose', method: 'POST', pattern: OPERATOR_PM_UNKNOWN_DISPOSE_ROUTE.source, write: true }),
  Object.freeze({ id: 'pm_approval_decide', method: 'POST', pattern: OPERATOR_PM_APPROVAL_DECIDE_ROUTE.source, write: true }),
  Object.freeze({ id: 'whiteboard_goal', method: 'POST', pattern: OPERATOR_WHITEBOARD_GOAL_ROUTE.source, write: true }),
  Object.freeze({ id: 'pages_list', method: 'GET', pattern: OPERATOR_PAGES_ROUTE.source, write: false }),
  Object.freeze({ id: 'page_version', method: 'GET', pattern: OPERATOR_PAGE_VERSION_ROUTE.source, write: false }),
  Object.freeze({ id: 'questions', method: 'GET', pattern: OPERATOR_QUESTIONS_ROUTE.source, write: false }),
  // An ordinary choice on a question card. The question service refuses every restricted boundary.
  Object.freeze({ id: 'question_answers', method: 'POST', pattern: OPERATOR_QUESTION_ANSWERS_ROUTE.source, write: true }),
  Object.freeze({ id: 'settings_agents', method: 'GET', pattern: OPERATOR_SETTINGS_AGENTS_PATH, write: false }),
  Object.freeze({ id: 'settings_report_language', method: 'GET', pattern: OPERATOR_REPORT_LANGUAGE_PATH, write: false }),
  Object.freeze({ id: 'settings_report_language_write', method: 'POST', pattern: OPERATOR_REPORT_LANGUAGE_ROUTE.source, write: true }),
  // It adds one row to the repository registry; the chosen folder stays unchanged.
  Object.freeze({ id: 'repository_open', method: 'POST', pattern: OPERATOR_REPOSITORY_OPEN_ROUTE.source, write: true }),
  // It runs `rh init` in the folder that the user confirmed.
  Object.freeze({ id: 'repository_setup', method: 'POST', pattern: OPERATOR_REPOSITORY_SETUP_ROUTE.source, write: true }),
  Object.freeze({ id: 'repository_documentation_language', method: 'GET', pattern: OPERATOR_DOCUMENTATION_LANGUAGE_ROUTE.source, write: false }),
  Object.freeze({ id: 'repository_documentation_language_write', method: 'POST', pattern: OPERATOR_DOCUMENTATION_LANGUAGE_ROUTE.source, write: true }),
  Object.freeze({ id: 'repository_project_profile', method: 'GET', pattern: OPERATOR_PROJECT_PROFILE_ROUTE.source, write: false }),
  Object.freeze({ id: 'repository_project_profile_write', method: 'POST', pattern: OPERATOR_PROJECT_PROFILE_ROUTE.source, write: true }),
  // The first write route: it changes only the host config's `agents` section.
  Object.freeze({ id: 'settings_agents_write', method: 'POST', pattern: OPERATOR_SETTINGS_AGENTS_ROUTE.source, write: true }),
  Object.freeze({ id: 'settings_seats', method: 'GET', pattern: OPERATOR_SETTINGS_SEATS_PATH, write: false }),
  Object.freeze({ id: 'settings_seat_overrides', method: 'GET', pattern: OPERATOR_SETTINGS_SEAT_OVERRIDES_PATH, write: false }),
  Object.freeze({ id: 'quota', method: 'GET', pattern: OPERATOR_QUOTA_PATH, write: false }),
  Object.freeze({ id: 'machines', method: 'GET', pattern: OPERATOR_MACHINES_PATH, write: false }),
  Object.freeze({ id: 'machine_load', method: 'GET', pattern: OPERATOR_MACHINE_LOAD_ROUTE.source, write: false }),
  // It changes only the host config's `seats` section; running panes keep their launch arguments.
  Object.freeze({ id: 'settings_seats_write', method: 'POST', pattern: OPERATOR_SETTINGS_SEATS_ROUTE.source, write: true }),
  // Owner-authorized route overrides in `seat_overrides`; running panes keep their launch arguments.
  Object.freeze({ id: 'settings_seat_overrides_write', method: 'POST', pattern: OPERATOR_SETTINGS_SEAT_OVERRIDES_ROUTE.source, write: true }),
  Object.freeze({ id: 'settings_seat_overrides_revoke', method: 'POST', pattern: OPERATOR_SETTINGS_SEAT_OVERRIDES_REVOKE_ROUTE.source, write: true }),
  Object.freeze({ id: 'architecture_modules', method: 'GET', pattern: OPERATOR_ARCHITECTURE_MODULES_ROUTE.source, write: false }),
  Object.freeze({ id: 'architecture_module', method: 'GET', pattern: OPERATOR_ARCHITECTURE_MODULE_ROUTE.source, write: false }),
  Object.freeze({ id: 'architecture_history', method: 'GET', pattern: OPERATOR_ARCHITECTURE_HISTORY_ROUTE.source, write: false }),
  Object.freeze({ id: 'architecture_refactor', method: 'GET', pattern: OPERATOR_ARCHITECTURE_REFACTOR_ROUTE.source, write: false }),
  Object.freeze({ id: 'architecture_map', method: 'GET', pattern: OPERATOR_ARCHITECTURE_MAP_ROUTE.source, write: false }),
  Object.freeze({ id: 'architecture_drift', method: 'GET', pattern: OPERATOR_ARCHITECTURE_DRIFT_ROUTE.source, write: false }),
  Object.freeze({ id: 'architecture_repairs', method: 'POST', pattern: OPERATOR_ARCHITECTURE_REPAIRS_ROUTE.source, write: true }),
  Object.freeze({ id: 'architecture_repair', method: 'GET', pattern: OPERATOR_ARCHITECTURE_REPAIR_VIEW_ROUTE.source, write: false }),
  Object.freeze({ id: 'architecture_docs_status', method: 'GET', pattern: OPERATOR_ARCHITECTURE_DOCS_STATUS_ROUTE.source, write: false }),
  Object.freeze({ id: 'architecture_docs_runs', method: 'POST', pattern: OPERATOR_ARCHITECTURE_DOCS_RUNS_ROUTE.source, write: true }),
  Object.freeze({ id: 'architecture_docs_run', method: 'GET', pattern: OPERATOR_ARCHITECTURE_DOCS_RUN_VIEW_ROUTE.source, write: false }),
] as const);

export type OperatorServerHost = '127.0.0.1' | '::1';

export interface OperatorServerOptions {
  readonly language_settings?: OperatorLanguageSettingsAdapter;
  /** Cache read only. Observation lifecycle runs outside the HTTP request. */
  readonly read_runtime_status?: () => RuntimeOverlay;
  readonly runtime_status_config?: string;
  /** Start the default herdr-core runtime status observer (operator serve). Ignored when a config file or cache reader is supplied. */
  readonly runtime_collector?: boolean;
  /**
   * Notify cache reader for the Bot access collector, which reads only this cache and runs no Herdr probe.
   * Without it, the Bot access collector starts the in-process notify collector and reads its cache.
   */
  readonly read_notify?: () => NotifyCacheV1;
  /** Dev Activity cache reader. GET serves only this cache; it never collects. */
  readonly read_dev_activity?: () => DevActivitySnapshotV2;
  /** Start the in-process Dev Activity collector (operator serve). Ignored when a cache reader is injected. */
  readonly dev_activity_collector?: boolean;
  /** Setup snapshot cache reader. GET serves only this cache; it never runs setup check. */
  readonly read_setup?: () => SetupSnapshotV3;
  /** Start the in-process setup collector (operator serve). Ignored when a cache reader is injected. */
  readonly setup_collector?: boolean;
  /** Bot access cache reader. GET serves only this cache; it never runs the doctor or Herdr. */
  readonly read_bot_access?: () => BotAccessCacheV1;
  /** Start the in-process Bot access collector (operator serve). Ignored when a cache reader is injected. */
  readonly bot_access_collector?: boolean;
  /** Docs cache reader by repository id. A file GET sends one object request to the reader it holds. */
  readonly read_docs?: (repositoryId: string) => DocsRepositoryCache;
  /** Start the in-process docs collector (operator serve). Ignored when a cache reader is injected. */
  readonly docs_collector?: boolean;
  /** Tests cache reader by repository id for the architecture map tests layer; never calls GitHub on GET. */
  readonly read_tests?: (repositoryId: string) => TestsRepositoryCache;
  /** Start the in-process tests collector (operator serve). Ignored when a cache reader is injected. */
  readonly tests_collector?: boolean;
  /** Direction board cache reader by repository id; never calls GitHub on GET. */
  readonly read_direction?: (repositoryId: string) => DirectionRepositoryCache;
  readonly read_feature_tree?: (repositoryId: string) => FeatureTreeCache;
  /** Start the in-process collectors of the direction board and the feature tree (operator serve). An injected cache reader replaces its collector. */
  readonly direction_collector?: boolean;
  /** Architecture map cache reader by repository id. GET serves only this cache; it runs no archctx or git. */
  readonly read_architecture_map?: (repositoryId: string) => ArchitectureMapRepositoryCache;
  /** Start the in-process architecture map collector (operator serve). Ignored when a cache reader is injected. */
  readonly architecture_map_collector?: boolean;
  /** Keep heavy background collectors on-demand with leases and idle worker retirement (used by `operator serve`). */
  readonly on_demand_collectors?: boolean;
  readonly read_quota?: () => Promise<unknown>;
  /** The board, parents and seats GETs read only memory. Tests inject the cache reads or the observer ports; production starts the observer. */
  readonly board_cache?: BoardObserverReads;
  readonly board_observer?: BoardObserverOptions;
  readonly host?: string;
  /** Port 0 is accepted by the effect for ephemeral test servers. */
  readonly port?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly max_concurrency?: number;
  readonly timeout_ms?: number;
  /**
   * Write routes admitted for POST in addition to the production ones. Each
   * one must match a `POST`, `write: true` entry of the route inventory, or the
   * server does not start. Only tests pass this.
   */
  readonly write_routes?: readonly OperatorWriteRoute[];
  /** The route inventory write routes bind to. Production uses OPERATOR_ROUTES; only tests inject another. */
  readonly route_inventory?: readonly OperatorRouteV1[];
  /** Agent runtime probe cache reader. GET and POST settings read only this cache; neither probes. */
  readonly read_agent_runtimes?: () => AgentRuntimesCacheV1;
  /** The environment chat ports. Production opens claude and runs the setup check and the rh CLI; only tests inject others. */
  readonly environment_chat?: {
    readonly runtime?: EnvironmentChatRuntimePort;
    readonly tools?: EnvironmentChatToolPorts;
    readonly home?: string;
  };
  readonly prepareConversation?: (signal: AbortSignal) => Promise<void>;
  /** The one durable PM client. Missing service never starts a resident host. */
  readonly pm_queue?: PmSupervisorClient;
  /** Architecture Steward OAR repair, live contract-drift and constraint-evidence ports (tests inject fakes). */
  readonly architecture_steward?: {
    readonly runtime?: ArchitectureStewardRuntimePort;
    readonly read_drift?: (repoPath: string, verifyGreen: boolean) => Promise<ContractDriftPacketV1> | ContractDriftPacketV1;
    readonly measure_constraints?: (repoPath: string) => Promise<ArchitectureConstraintEvidence | null>;
  };
  readonly architecture_docs?: {
    readonly runtime?: ArchitectureDocsRuntimePort;
    readonly read_status?: ArchitectureDocsHostOptions['read_status'];
    readonly run_cli?: ArchitectureDocsHostOptions['run_cli'];
  };
}

const RH_CLI_ENTRY = fileURLToPath(new URL('../../cli/index.ts', import.meta.url));
const ENVIRONMENT_CHAT_REPAIR_TIMEOUT_MS = 5 * 60_000;

/** The production tool ports: the setup collector's child, the rh CLI with fixed argv, and the registry roots. */
function environmentChatToolPorts(env: NodeJS.ProcessEnv | undefined): EnvironmentChatToolPorts {
  const childEnv = env ?? process.env;
  return {
    check: async (signal) => {
      const outcome = await collectSetupSnapshot({ env: childEnv, signal });
      return outcome.ok ? { ok: true, snapshot: outcome.snapshot } : { ok: false };
    },
    run_rh: async (argv, signal, directory = 'home') => {
      const result = await runSetupProcess([RH_CLI_ENTRY, ...argv], {
        // `check` collects from the operator's own directory.
        cwd: directory === 'home' ? childEnv.HOME ?? process.cwd() : process.cwd(), env: childEnv, timeout_ms: ENVIRONMENT_CHAT_REPAIR_TIMEOUT_MS, signal, service: 'environment-chat', capture_stderr: true,
      });
      return result.ok ? result : { ok: false, stderr: result.stderr ?? '' };
    },
    shared_settings_refusal: () => sharedSettingsRefusal(childEnv),
    code_roots: () => readRepoHarnessRegistrySnapshot({ env: childEnv }).repos.map(repo => repo.path),
  };
}

export interface OperatorServerHandle {
  readonly host: OperatorServerHost;
  readonly port: number;
  readonly url: string;
  /** Per-process secret presented in `X-Repo-Harness-Write-Token` for POST writes; never serialize in HTTP responses or logs. */
  readonly write_token: string;
  readonly close: () => Promise<void>;
}

export interface OperatorHealthResponseV2 {
  readonly ok: true;
  readonly service: typeof OPERATOR_SERVICE_NAME;
  readonly protocol: typeof OPERATOR_SERVER_PROTOCOL;
  readonly version: string;
}

export interface OperatorErrorResponseV1 {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly next_action: string;
    /** Only `github_remote_missing` of the docs routes sends it. */
    readonly detail?: DocsRemoteMismatchV1;
  };
}

/** Native-only reads and write routes implement POST only. */
const OPERATOR_ALLOWED_METHODS = 'GET, HEAD' as const;
const OPERATOR_WRITE_ALLOWED_METHODS = 'POST' as const;

export async function startOperatorServer(
  options: OperatorServerOptions = {},
): Promise<OperatorServerHandle> {
  const host = assertLoopbackHost(options.host);
  const port = assertPort(options.port);
  const maxConcurrency = assertCollectionOption(options.max_concurrency, 'max_concurrency', 1, 16);
  const timeoutMs = assertCollectionOption(options.timeout_ms, 'timeout_ms', 1_000, 30_000);
  const activeTaskReadCancellers = new Set<() => void>();
  const activeTaskReadCompletions = new Set<Promise<void>>();
  const boardEnvironment: NodeJS.ProcessEnv = { ...process.env, ...repositoryWorkerEnvironment(options.env), ...OPERATOR_READ_ONLY_GIT_ENVIRONMENT, GH_PROMPT_DISABLED: '1' };

  const handleBoundedTaskRead = createBoundedTaskReadHandler(
    options, maxConcurrency, timeoutMs, activeTaskReadCancellers, activeTaskReadCompletions, () => closed,
  );

  const writeToken = createOperatorWriteToken();
  const bbsHome = createOperatorBbsHome({ env: options.env, token: writeToken, max_concurrency: maxConcurrency });
  const conversation = createOperatorConversationRoute({
    prepareConversation: options.prepareConversation,
    env: options.env, token: writeToken, max_concurrency: maxConcurrency, timeout_ms: timeoutMs,
  });
  const readAgentRuntimes = (): AgentRuntimesCacheV1 =>
    (options.read_agent_runtimes ?? setup?.read_agent_runtimes ?? (() => ({ status: 'unavailable', reason: 'collection_pending' } as const)))();
  // An injected route (tests only; the serve CLI strips write_routes) replaces
  // the production binding with the same id, so a test serves its own handler
  // behind the production inventory entry.
  const injectedWriteRoutes = options.write_routes ?? [];
  // The host starts on the first chat request, so a server that serves no chat opens no session and writes no chat state.
  let environmentChat: EnvironmentChatHost | null = null;
  const environmentChatHost = (): EnvironmentChatHost => {
    environmentChat ??= createEnvironmentChatHost({
      env: options.env,
      home: options.environment_chat?.home,
      runtime: options.environment_chat?.runtime ?? claudeEnvironmentChatRuntime,
      tools: options.environment_chat?.tools ?? environmentChatToolPorts(options.env),
      refresh_setup: () => setup?.wake(),
    });
    return environmentChat;
  };
  // The collectors start below, after the write routes; a request arrives only after both.
  const readGithub = (id: string) => devActivity?.read_github(id);
  const readDocsCache = (id: string) => (options.read_docs ?? docs?.read ?? (() => ({ state: 'unavailable', reason: 'docs_pending' }) as const))(id);
  const readFeatureTreeCache = (id: string) => (options.read_feature_tree ?? featureTree?.read ?? (() => ({ state: 'unavailable', reason: 'direction_pending' }) as const))(id);
  const whiteboard = createWhiteboardStore({ env: options.env, read_github: readGithub });
  const readSetupCache = (): SetupSnapshotV3 => decodeSetupSnapshot((options.read_setup ?? setup?.read ?? unavailableSetupSnapshot)());
  const injectedDriftRead = options.architecture_steward?.read_drift;
  // Close aborts the evidence reads of running repairs; each drift read also has the archctx view budget.
  const stewardReads = new AbortController();
  const readLiveDrift = (target: ArchitectureDriftReadTarget, verifyGreen: boolean, expected: ProjectionExpectedSnapshotV1 | null): Promise<ContractDriftPacketV1> => {
    if (injectedDriftRead) return Promise.resolve().then(() => injectedDriftRead(target.repository_path, verifyGreen));
    const { ARCHITECTURE_VIEW_TIMEOUT_MS } = require('../architecture/architecture-read') as typeof import('../architecture/architecture-read');
    const { decodeContractDriftPacket } = require('archctx-contracts') as typeof import('archctx-contracts');
    const request: ArchitectureRequest = { kind: 'architecture_drift', repository_id: target.repository_id, verify_green: verifyGreen, expected_snapshot: expected };
    return readOperatorTaskProcess({
      env: options.env, kind: 'architecture', request, decode: value => decodeContractDriftPacket(value), failures: ARCHITECTURE_FAILURES,
      signal: AbortSignal.any([stewardReads.signal, AbortSignal.timeout(ARCHITECTURE_VIEW_TIMEOUT_MS)]),
    });
  };
  const resolveRegisteredRepoPath = (repositoryId: string): string | null => {
    const match = readRepoHarnessRegistrySnapshot({ env: options.env }).repos.find(entry => entry.id === repositoryId);
    return match ? match.path : null;
  };
  const readProjectTools = createProjectToolsRead(options.env);
  const readPages = createPageRead(options.env ?? process.env, resolveRegisteredRepoPath);
  const questions = createOperatorQuestions({ env: options.env, child_env: boardEnvironment, queue: options.pm_queue });
  const readGoverningAdrs = (target: ArchitectureDriftReadTarget, affectedNodes: readonly string[]): readonly GoverningAdrSummary[] => {
    if (affectedNodes.length === 0) return [];
    const { readCommittedNativeContext } = require('../architecture/model-reader') as typeof import('../architecture/model-reader');
    const { context } = readCommittedNativeContext(target.repository_path);
    const nodes = context.model.nodes;
    const parents = new Map<string, string>();
    const children = new Map<string, string[]>();
    for (const node of nodes) {
      if (typeof node.id !== 'string' || typeof node.parent !== 'string') continue;
      parents.set(node.id, node.parent);
      const list = children.get(node.parent) ?? [];
      list.push(node.id);
      children.set(node.parent, list);
    }
    const related = new Set<string>();
    const up = [...affectedNodes];
    while (up.length > 0) {
      const id = up.pop()!;
      if (related.has(id)) continue;
      related.add(id);
      const parent = parents.get(id);
      if (parent !== undefined) up.push(parent);
    }
    const down = [...affectedNodes];
    while (down.length > 0) {
      const id = down.pop()!;
      for (const child of children.get(id) ?? []) {
        if (related.has(child)) continue;
        related.add(child);
        down.push(child);
      }
    }
    return context.decisions
      .filter(decision => decision.appliesTo.some(nodeId => related.has(nodeId)))
      .map(decision => ({ id: decision.id, title: decision.title, path: decision.path }));
  };
  let architectureSteward: ArchitectureStewardHost | null = null;
  const architectureStewardHost = (): ArchitectureStewardHost => {
    if (architectureSteward === null) {
      const { claudeArchitectureStewardRuntime, createArchitectureStewardHost } = require('./architecture-steward-host') as typeof import('./architecture-steward-host');
      architectureSteward = createArchitectureStewardHost({
        runtime: options.architecture_steward?.runtime ?? claudeArchitectureStewardRuntime,
        read_drift: readLiveDrift,
        read_governing_adrs: readGoverningAdrs,
        // Without a map collector there is no constraint evidence, so no repair is verified.
        measure_constraints: target => options.architecture_steward?.measure_constraints?.(target.repository_path)
          ?? architectureMap?.measure(target.repository_id, stewardReads.signal) ?? Promise.resolve(null),
      });
    }
    return architectureSteward;
  };
  let architectureDocs: ArchitectureDocsHost | null = null;
  const architectureDocsHost = (): ArchitectureDocsHost => {
    if (architectureDocs === null) {
      const { claudeArchitectureDocsRuntime, createArchitectureDocsHost } = require('./architecture-docs-host') as typeof import('./architecture-docs-host');
      architectureDocs = createArchitectureDocsHost({
        env: options.env,
        runtime: options.architecture_docs?.runtime ?? claudeArchitectureDocsRuntime,
        read_status: options.architecture_docs?.read_status,
        run_cli: options.architecture_docs?.run_cli,
      });
    }
    return architectureDocs;
  };
  const repositoryRegistered = (id: string): void => {
    for (const collector of [docs, tests, direction, featureTree, architectureMap, boardObserver]) collector?.registered(id);
  };
  const writeRoutes = [
    ...conversation.writeRoutes,
    agentsSettingsWriteRoute(readAgentRuntimes, options.env),
    environmentChatMessagesWriteRoute({
      host: environmentChatHost,
      enabled_runtimes: () => readAgentsConfiguration(options.env).agents.enabled,
      read_setup: readSetupCache,
    }),
    environmentChatAbortWriteRoute({ host: environmentChatHost }),
    reportingLanguageWriteRoute(options.language_settings),
    repositoryOpenWriteRoute(options.env, repositoryRegistered),
    repositorySetupWriteRoute(options.env, repositoryRegistered),
    documentationLanguageWriteRoute(options.env),
    projectProfileWriteRoute(options.env),
    pmConfigurationWriteRoute(options.env),
    seatsSettingsWriteRoute(options.env),
    seatOverridesWriteRoute(options.env),
    seatOverridesRevokeWriteRoute(options.env),
    architectureRepairsWriteRoute({
      host: architectureStewardHost,
      enabled_runtimes: () => readAgentsConfiguration(options.env).agents.enabled,
      resolve_repository_path: resolveRegisteredRepoPath,
    }),
    architectureDocsRunsWriteRoute({
      host: architectureDocsHost,
      enabled_runtimes: () => readAgentsConfiguration(options.env).agents.enabled,
      resolve_repository_path: resolveRegisteredRepoPath,
    }),
    questions.write_route,
    ...pmChatWriteRoutes({ store: whiteboard, queue: options.pm_queue }),
  ].filter(route => !injectedWriteRoutes.some(injected => injected.id === route.id))
    .concat(injectedWriteRoutes);
  // The inventory is the one write authority: a handler it does not declare
  // as a POST write route is a second authority, and a declared write route
  // without a handler is a broken contract, so the server refuses to start.
  const routeInventory = options.route_inventory ?? OPERATOR_ROUTES;
  for (const route of writeRoutes) {
    const entry = routeInventory.find(candidate => candidate.id === route.id);
    if (entry?.method !== 'POST' || entry.write !== true || entry.pattern !== route.path.source) {
      throw new OperatorServerError('invalid_argument', `write route ${JSON.stringify(route.id)} has no matching POST write entry in the route inventory`, 400);
    }
  }
  for (const entry of routeInventory) {
    if (entry.write && !writeRoutes.some(route => route.id === entry.id)) {
      throw new OperatorServerError('invalid_argument', `route inventory entry ${JSON.stringify(entry.id)} has no write route`, 400);
    }
  }
  const matchWriteRoute = (pathname: string): { readonly route: OperatorWriteRoute; readonly params: readonly string[] } | null => {
    for (const route of writeRoutes) {
      const match = route.path.exec(pathname);
      if (match !== null && match[0] === pathname) return { route, params: match.slice(1) };
    }
    return null;
  };

  const handleRequest = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const method = request.method ?? 'GET';
    const headOnly = method === 'HEAD';
    const expectedAuthority = expectedRequestAuthority(host, request);
    const requestHost = request.headers.host?.trim().toLowerCase();
    if (expectedAuthority === null || requestHost !== expectedAuthority) {
      sendRefusal(request, response, 421, errorBody('host_not_allowed', 'The request Host is not allowed.'), headOnly);
      return;
    }
    const expectedOrigin = `http://${expectedAuthority}`;
    const requestOrigin = request.headers.origin;
    if (requestOrigin !== undefined && requestOrigin !== expectedOrigin) {
      sendRefusal(request, response, 403, errorBody('origin_not_allowed', 'The request Origin is not allowed.'), headOnly);
      return;
    }
    // A write is identified before it is routed: cross-origin requests and
    // non-GET/HEAD/POST verbs (including CORS OPTIONS preflight) are refused.
    const write = method === 'POST';
    if (!write && method !== 'GET' && method !== 'HEAD') {
      sendRefusal(request, response, 405, errorBody('method_not_allowed', 'Only GET and HEAD are supported.'), false, {
        Allow: OPERATOR_ALLOWED_METHODS,
      });
      return;
    }

    let url: URL;
    try {
      url = new URL(request.url ?? '/', expectedOrigin);
      if (url.origin !== expectedOrigin) {
        sendRefusal(request, response, 421, errorBody('host_not_allowed', 'The request URL authority is not allowed.'), headOnly);
        return;
      }
    } catch (_error) {
      sendRefusal(request, response, 400, errorBody('invalid_request', 'The request URL is invalid.'), headOnly);
      return;
    }
    const pathname = url.pathname;
    if (pathname === OPERATOR_HOME_BBS_PATH) {
      if (write) await bbsHome.handle({ request, response, url, headOnly });
      else sendRefusal(request, response, 405, errorBody('method_not_allowed', 'Only POST is supported.'), headOnly, {
        Allow: OPERATOR_WRITE_ALLOWED_METHODS,
      });
      return;
    }
    if (pathname === OPERATOR_ENVIRONMENT_CHAT_HISTORY_PATH) {
      if (write) await readEnvironmentChatHistory({ request,response,url,headOnly },writeToken,environmentChatHost,()=>closed);
      else sendRefusal(request,response,405,errorBody('method_not_allowed','Only POST is supported.'),headOnly,{Allow:OPERATOR_WRITE_ALLOWED_METHODS});
      return;
    }
    if (OPERATOR_PM_THREAD_READ_ROUTE.test(pathname) || OPERATOR_PM_INPUT_STATUS_ROUTE.test(pathname)) {
      if (write) await readPmThread({ request, response, url, headOnly }, options.pm_queue, writeToken);
      else sendRefusal(request, response, 405, errorBody('method_not_allowed', 'Only POST is supported.'), headOnly, {
        Allow: OPERATOR_WRITE_ALLOWED_METHODS,
      });
      return;
    }
    if (OPERATOR_PM_APPROVALS_READ_ROUTE.test(pathname)) {
      if (write) await readPmApprovals({request,response,url,headOnly},options.pm_queue,writeToken);
      else sendRefusal(request,response,405,errorBody('method_not_allowed','Only POST is supported.'),headOnly,{Allow:OPERATOR_WRITE_ALLOWED_METHODS});
      return;
    }
    if(OPERATOR_PM_UNKNOWN_PREVIEW_ROUTE.test(pathname)||OPERATOR_PM_UNKNOWN_STATUS_ROUTE.test(pathname)){
      if(write)await readPmUnknownDisposition({request,response,url,headOnly},options.pm_queue,writeToken);
      else sendRefusal(request,response,405,errorBody('method_not_allowed','Only POST is supported.'),headOnly,{Allow:OPERATOR_WRITE_ALLOWED_METHODS});
      return;
    }
    if ((OPERATOR_PM_APPROVAL_DECIDE_ROUTE.test(pathname)||OPERATOR_PM_UNKNOWN_DISPOSE_ROUTE.test(pathname)) && !admitPmApprovalChannel({request,response,url,headOnly}))return;
    if (OPERATOR_PM_CONFIGURATION_READ_ROUTE.test(pathname)) {
      if (write) await readPmConfiguration({ request, response, url, headOnly }, writeToken, options.env);
      else sendRefusal(request, response, 405, errorBody('method_not_allowed', 'Only POST is supported.'), headOnly, { Allow: OPERATOR_WRITE_ALLOWED_METHODS });
      return;
    }
    if (OPERATOR_PM_CONFIGURATION_APPLY_ROUTE.test(pathname) && !admitPmConfigurationChannel({ request, response, url, headOnly })) return;
    if (OPERATOR_QUESTION_ANSWERS_ROUTE.test(pathname) && (request.headers.origin !== undefined || request.headers['sec-fetch-site'] !== undefined || url.search !== '')) {
      sendRefusal(request,response,403,errorBody('origin_not_allowed','Only the native desktop channel can answer questions.','Use the desktop app.'),headOnly);return;
    }
    const writeMatch = matchWriteRoute(pathname);
    if (pathname === OPERATOR_CONVERSATION_READ_PATH || pathname === OPERATOR_CONVERSATION_OBSERVE_PATH || pathname === OPERATOR_CONVERSATION_CLOSE_PATH
      || (writeMatch && conversation.writeRoutes.includes(writeMatch.route))) {
      if (write) await conversation.handle({ request, response, url, headOnly }, writeMatch?.route);
      else sendRefusal(request, response, 405, errorBody('method_not_allowed', 'Only POST is supported.'), headOnly, {
        Allow: OPERATOR_WRITE_ALLOWED_METHODS,
      });
      return;
    }
    if (write) {
      if (writeMatch === null) {
        sendRefusal(request, response, 405, errorBody('method_not_allowed', 'Only GET and HEAD are supported.'), false, {
          Allow: OPERATOR_ALLOWED_METHODS,
        });
        return;
      }
      const reply = await handleOperatorWrite({
        request,
        route: writeMatch.route,
        params: writeMatch.params,
        token: writeToken,
        env: options.env,
      });
      const replyHeaders: Readonly<Record<string, string>> = reply.close ? { Connection: 'close' } : {};
      if (reply.refused) sendRefusal(request, response, reply.status, reply.body as unknown as OperatorErrorResponseV1, false, replyHeaders);
      else sendJson(response, reply.status, reply.body, false, replyHeaders);
      return;
    }
    // A write path may also be a read resource; only a write-only path refuses GET.
    if (writeMatch !== null && !routeInventory.some(entry => entry.method === 'GET'
      && (entry.pattern === pathname || entry.pattern === writeMatch.route.path.source))) {
      sendRefusal(request, response, 405, errorBody('method_not_allowed', 'Only POST is supported.'), headOnly, {
        Allow: OPERATOR_WRITE_ALLOWED_METHODS,
      });
      return;
    }
    const fetchSite = request.headers['sec-fetch-site'];
    if (pathname.startsWith('/api/') && fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      sendJson(response, 403, { code: 'fetch_site_not_allowed' }, headOnly); return;
    }
    if (pathname === OPERATOR_HEALTH_PATH) {
      const health: OperatorHealthResponseV2 = {
        ok: true,
        service: OPERATOR_SERVICE_NAME,
        protocol: OPERATOR_SERVER_PROTOCOL,
        version: PACKAGE_VERSION,
      };
      sendJson(response, 200, health, headOnly);
      return;
    }

    const read = { request, response, url, headOnly };
    if (handleHomeRead(read, home)
      || handleArchitectureRead(read, architecture)
      || await readProgress(read)
      || readDocs(read)
      || readDirection(read)
      || readFeatureTree(read)
      || readProjectTools(read)
      || await readPages(read)
      || await questions.read(read)
      || await readEnvironment(read)) return;

    /**
     * The API prefix is claimed case-insensitively while the routes above stay
     * exact, because the static fallback resolves case-insensitively on macOS
     * and Windows: `/API/v1/dev-activity` matched no API route, fell through
     * to the SPA shell, and answered a navigation with 200 HTML. Anything under
     * the API prefix that reached here is a missing API route and says so.
     */
    const apiPathname = pathname.toLowerCase();
    if (apiPathname === OPERATOR_API_PATH_PREFIX || apiPathname.startsWith(`${OPERATOR_API_PATH_PREFIX}/`)) {
      sendRefusal(request, response, 404, errorBody('not_found', 'The requested operator API route does not exist.'), headOnly);
      return;
    }

    sendRefusal(request, response, 404, errorBody('not_found', 'The requested operator route does not exist.'), headOnly);
  };

  if (options.runtime_status_config && options.read_runtime_status) throw new OperatorServerError('invalid_argument', 'Select runtime config or cache reader.', 400);
  // Collector groups of a server that died with SIGKILL have no other owner.
  reapOrphanedProcessGroups();
  const runtimeService = options.runtime_status_config
    ? await startRuntimeService(options.runtime_status_config, { ...process.env, ...options.env })
    : options.runtime_collector && !options.read_runtime_status
      ? await startDefaultRuntimeService({ ...process.env, ...options.env })
      : null;
  const onDemand = options.on_demand_collectors === true;
  const devActivity = options.dev_activity_collector && !options.read_dev_activity
    ? startDevActivityCollector({
      env: options.env,
      read_runtime: options.read_runtime_status ?? runtimeService?.read ?? null,
      ...(onDemand ? { max_concurrency: 1 } : {}),
    })
    : null;
  const setup = options.setup_collector && !options.read_setup
    ? startSetupCollector({ env: options.env, agent_runtimes: {}, ...(onDemand ? { on_demand: true } : {}) })
    : null;
  const botAccessCollects = options.bot_access_collector === true && !options.read_bot_access;
  const notify = botAccessCollects && !options.read_notify ? startNotifyCollector({ env: options.env }) : null;
  const botAccess = botAccessCollects
    ? startBotAccessCollector({ env: options.env, read_notify: options.read_notify ?? notify!.read, first_cycle_after: notify?.settled() })
    : null;
  const docs = options.docs_collector && !options.read_docs
    ? startDocsCollector({ env: options.env, read_dev_activity: options.read_dev_activity ?? devActivity?.read ?? unavailableDevActivitySnapshot, ...(onDemand ? { on_demand: true } : {}) })
    : null;
  const tests = options.tests_collector && !options.read_tests
    ? startTestsCollector({ env: options.env, read_dev_activity: options.read_dev_activity ?? devActivity?.read ?? unavailableDevActivitySnapshot, ...(onDemand ? { on_demand: true } : {}) })
    : null;
  const collectorGithub = devActivity?.read_github
    ?? ((id: string) => {
      // A snapshot that was collected leaves out only a repository that it could not read.
      const activity = (options.read_dev_activity ?? unavailableDevActivitySnapshot)();
      return activity.status === 'unavailable' ? undefined : activity.repositories.find(repository => repository.repository_id === id)?.github ?? null;
    });
  const direction = options.direction_collector && !options.read_direction
    ? startDirectionCollector({ env: options.env, read_github: collectorGithub, ...(onDemand && devActivity ? { first_cycle_after: devActivity.settled() } : {}) })
    : null;
  const featureTree = options.direction_collector && !options.read_feature_tree
    ? startFeatureTreeCollector({ env: options.env, read_github: collectorGithub, ...(onDemand ? { on_demand: true } : {}) })
    : null;
  const architectureMap = options.architecture_map_collector && !options.read_architecture_map
    ? startArchitectureMapCollector({
      env: options.env,
      read_pull_requests: repositoryId => architecturePullRequestsSource((options.read_dev_activity ?? devActivity?.read ?? unavailableDevActivitySnapshot)(), repositoryId),
      read_tests: options.read_tests ?? tests?.read,
      first_cycle_after: devActivity?.settled(),
      ...(onDemand ? { on_demand: true } : {}),
    })
    : null;
  const boardObserver = options.board_cache
    ? null
    : startBoardObserver({ env: options.env, ...(onDemand ? { on_demand: true, idle_retire_ms: 10_000 } : {}), ...options.board_observer });
  const boardReads: BoardObserverReads = options.board_cache ?? boardObserver!;
  const isClosed = () => closed;
  const home = {
    env: options.env,
    runtime: options.read_runtime_status ?? runtimeService?.read ?? unavailableRuntimeOverlay,
    activity: options.read_dev_activity ?? devActivity?.read ?? unavailableDevActivitySnapshot,
  };
  const architecture = {
    handleBoundedTaskRead,
    activeTaskReadCancellers,
    activeTaskReadCompletions,
    injectedDriftRead,
    resolveRegisteredRepoPath,
    architectureStewardHost,
    architectureDocsHost,
    docsEnv: options.env,
    readDocsStatus: options.architecture_docs?.read_status,
    isClosed,
    readMap: options.read_architecture_map ?? architectureMap?.read ?? (() => ({ state: 'unavailable', reason: 'architecture_map_pending' }) as const),
  };
  const dayCache = createBoardDayCache({
    env: boardEnvironment,
    changed: id => {
      const activity = home.activity();
      const github = activity.repositories.find(repo => repo.repository_id === id)?.sources.find(source => source.kind === 'github');
      if (github?.status !== 'ok') return null;
      return JSON.stringify(activity.items.flatMap(item => {
        const pr = item.repository_id === id ? item.pull_request : null;
        return pr === null ? [] : [[pr.number, pr.state, pr.head_sha, pr.updated_at, pr.ci, pr.review, pr.merged_at, pr.closed_at]];
      }));
    },
  });
  const readProgress = createProgressRead(boardReads, dayCache);
  const readDocs = createDocsRead(
    readDocsCache,
    maxConcurrency, timeoutMs, isClosed,
  );
  const collectedDirection = options.read_direction ?? direction?.read ?? (() => ({ state: 'unavailable', reason: 'direction_pending' }) as const);
  const latestDirection = (id: string) => whiteboard.latest(id, collectedDirection(id));
  const readDirection = createDirectionRead(latestDirection);
  const readFeatureTree = createFeatureTreeRead(readFeatureTreeCache);
  const readEnvironment = createEnvironmentRead(
    options, readSetupCache, readAgentRuntimes, options.read_bot_access ?? botAccess?.read ?? (() => ({ state: 'pending' }) as const),
    environmentChatHost, isClosed,
  );
  const server: Server = createServer((request, response) => {
    void handleRequest(request, response).catch((_error) => {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      sendRefusal(request, response, 500, errorBody('operator_server_unavailable', 'Operator server failed to handle the request.'));
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (error: Error) => {
      server.removeListener('listening', onListening);
      runtimeService?.close();
      void devActivity?.close();
      void setup?.close();
      void botAccess?.close();
      void notify?.close();
      void docs?.close();
      void tests?.close();
      void direction?.close();
      void featureTree?.close();
      void architectureMap?.close();
      void boardObserver?.close();
      void dayCache.close();
      rejectListen(error);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolveListen();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    throw new OperatorServerError('operator_server_unavailable', 'Operator server did not expose a TCP address.');
  }
  const actualPort = address.port;
  const urlHost = host === '::1' ? `[${host}]` : host;
  let closed = false;
  let closeCompletion: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closeCompletion) return closeCompletion;
    closed = true;
    stewardReads.abort();
    questions.close();
    runtimeService?.close();
    const bbsHomeClosed = bbsHome.close();
    const conversationClosed = conversation.close();
    closeCompletion = Promise.resolve().then(async () => {
      await Promise.all([bbsHomeClosed, conversationClosed, dayCache.close(), boardObserver?.close(), devActivity?.close(), setup?.close(), botAccess?.close(), notify?.close(), docs?.close(), tests?.close(), direction?.close(), featureTree?.close(), architectureMap?.close(), Promise.all([environmentChat?.close(), architectureSteward?.close(), architectureDocs?.close()])]);
      // Close admission and cancel every owner before waiting for any one of
      // them: a retiring read must not leave other queues launching work.
      for (const cancel of activeTaskReadCancellers) cancel();
      await Promise.allSettled([
        ...activeTaskReadCompletions,
      ]);
      if (!server.listening) return;
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((error?: Error) => {
          if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') rejectClose(error);
          else resolveClose();
        });
      });
    });
    return closeCompletion;
  };

  return Object.freeze({
    host,
    port: actualPort,
    url: `http://${urlHost}:${actualPort}`,
    write_token: writeToken,
    close,
  });
}
