import { SETUP_REPAIR_ROUTE } from '../../src/core/setup/repair';
import { describe, expect, test } from 'bun:test';

import { OPERATOR_ARCHITECTURE_MAP_ROUTE } from '../../src/core/operator/architecture-map';
import { OPERATOR_DIRECTION_CHOICE_ROUTE } from '../../src/core/operator/direction';
import { OPERATOR_PM_UNKNOWN_PREVIEW_ROUTE,OPERATOR_PM_UNKNOWN_STATUS_ROUTE,OPERATOR_PM_UNKNOWN_DISPOSE_ROUTE, OPERATOR_PM_CHAT_ABORT_ROUTE, OPERATOR_PM_CHAT_MESSAGES_ROUTE, OPERATOR_PM_THREAD_READ_ROUTE, OPERATOR_PM_INPUT_STATUS_ROUTE, OPERATOR_PM_APPROVALS_READ_ROUTE, OPERATOR_PM_APPROVAL_DECIDE_ROUTE, OPERATOR_WHITEBOARD_GOAL_ROUTE } from '../../src/core/operator/pm-chat';
import { OPERATOR_PM_CONFIGURATION_READ_ROUTE, OPERATOR_PM_CONFIGURATION_APPLY_ROUTE } from '../../src/core/operator/pm-configuration';
import { OPERATOR_PM_DEFAULT_BRAIN_READ_ROUTE, OPERATOR_PM_DEFAULT_BRAIN_APPLY_ROUTE } from '../../src/core/operator/pm-default-brain';
import { executionChildEnvironment } from '../../src/effects/git/execution-child-environment';
import {
  OPERATOR_API_PATH_PREFIX,
  OPERATOR_ARCHITECTURE_MODULES_ROUTE,
  OPERATOR_ARCHITECTURE_MODULE_ROUTE,
  OPERATOR_ARCHITECTURE_HISTORY_ROUTE,
  OPERATOR_ARCHITECTURE_REFACTOR_ROUTE,
  OPERATOR_BOARD_SEATS_ROUTE,
  OPERATOR_BOARD_PARENTS_ROUTE,
  OPERATOR_BOARD_ROUTE,
  OPERATOR_DEV_ACTIVITY_PATH,
  OPERATOR_REPOSITORIES_PATH,
  OPERATOR_SETUP_PATH,
  OPERATOR_BOT_ACCESS_PATH,
  OPERATOR_DOCS_TREE_ROUTE,
  OPERATOR_DOCS_FILE_ROUTE,
  OPERATOR_PAGES_ROUTE,
  OPERATOR_PAGE_VERSION_ROUTE,
  OPERATOR_HEALTH_PATH,
  OPERATOR_RUNTIME_STATUS_PATH,
  OPERATOR_ROUTES,
  type OperatorRouteV1,
} from '../../src/effects/operator/server';
import { OPERATOR_HOME_BBS_PATH } from '../../src/effects/operator/bbs-home';
import {
  OPERATOR_CONVERSATION_CLOSE_PATH,
  OPERATOR_CONVERSATION_OBSERVE_PATH,
  OPERATOR_CONVERSATION_FEEDBACK_ROUTE,
  OPERATOR_CONVERSATION_FOCUS_ROUTE,
  OPERATOR_CONVERSATION_SHELL_END_ROUTE,
  OPERATOR_CONVERSATION_SHELL_OPEN_ROUTE,
  OPERATOR_CONVERSATION_READ_PATH,
} from '../../src/effects/operator/conversation-route';
import { OPERATOR_SETTINGS_AGENTS_PATH, OPERATOR_SETTINGS_AGENTS_ROUTE } from '../../src/effects/operator/agents-settings-route';
import {
  OPERATOR_SETTINGS_SEATS_PATH,
  OPERATOR_SETTINGS_SEATS_ROUTE,
  OPERATOR_SETTINGS_SEAT_OVERRIDES_PATH,
  OPERATOR_SETTINGS_SEAT_OVERRIDES_REVOKE_ROUTE,
  OPERATOR_SETTINGS_SEAT_OVERRIDES_ROUTE,
} from '../../src/effects/operator/seats-settings-route';
import { OPERATOR_QUOTA_PATH } from '../../src/core/board/seats-dispatch/quota';
import { OPERATOR_ENVIRONMENT_CHAT_ABORT_ROUTE, OPERATOR_ENVIRONMENT_CHAT_HISTORY_PATH, OPERATOR_ENVIRONMENT_CHAT_MESSAGES_ROUTE, OPERATOR_ENVIRONMENT_CHAT_SESSION_ROUTE } from '../../src/effects/operator/environment-chat-route';
import { OPERATOR_ARCHITECTURE_DRIFT_ROUTE } from '../../src/core/operator/architecture-steward';

/**
 * Scan the declared inventory independently of the write flag. A native
 * read on POST needs an explicit exemption from the write list.
 */
function writeRouteIds(routes: readonly OperatorRouteV1[]): readonly string[] {
  return routes.filter((route) => route.write || !['GET', 'HEAD'].includes(route.method)).map((route) => route.id);
}

describe('operator structural write boundary', () => {
  test('execution child environment removes repository-selecting Git variables', () => {
    expect(executionChildEnvironment({ PATH: '/bin', GIT_DIR: '/x', GIT_WORK_TREE: '/y', GIT_COMMON_DIR: '/z' })).toEqual({
      PATH: '/bin', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
    });
  });
  test('declares only the admitted write routes and rejects every mutation verb even when mislabeled read-only', () => {
    const admittedWrites = [
      'conversation_feedback', 'conversation_focus', 'conversation_shell_open', 'conversation_shell_end',
      'setup_repair', 'environment_chat_messages', 'environment_chat_abort',
      'pm_configuration_apply', 'pm_default_brain_apply', 'pm_chat_messages', 'pm_chat_abort', 'pm_unknown_dispose', 'pm_approval_decide', 'whiteboard_goal', 'whiteboard_choice',
      'question_answers', 'mcp_remove', 'settings_report_language_write',
      'repository_open', 'repository_create', 'repository_setup', 'repository_documentation_language_write', 'repository_project_profile_write', 'settings_agents_write', 'settings_seats_write',
      'settings_seat_overrides_write', 'settings_seat_overrides_revoke',
      'architecture_docs_runs',
    ];
    const postRoutes = ['home_bbs', 'conversation_read', 'conversation_observe', 'conversation_close', ...admittedWrites.slice(0, 7), 'environment_chat_history',
      'pm_thread_read', 'pm_input_status', 'pm_approvals_read', 'pm_unknown_preview','pm_unknown_status','pm_configuration_read', ...admittedWrites.slice(7, 8), 'pm_default_brain_read', ...admittedWrites.slice(8)];
    expect(writeRouteIds(OPERATOR_ROUTES)).toEqual(postRoutes);
    expect(OPERATOR_ROUTES.filter(route => route.write).map(route => route.id)).toEqual(admittedWrites);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      const mutation: OperatorRouteV1 = { id: 'fake_write', method, pattern: '/api/v1/fleet/tasks/anything', write: false };
      expect(writeRouteIds([...OPERATOR_ROUTES, mutation])).toEqual([...postRoutes, 'fake_write']);
    }
    expect(writeRouteIds([...OPERATOR_ROUTES, { id: 'get_write', method: 'GET', pattern: '/api/write', write: true }])).toEqual([...postRoutes, 'get_write']);
  });

  test('the dispatcher admits only GET, HEAD and POST for native or matched write routes', async () => {
    const source = await Bun.file(new URL('../../src/effects/operator/server.ts', import.meta.url)).text();
    // Scan executable method comparisons as well as the declared inventory.
    // This catches a mutation branch omitted from OPERATOR_ROUTES.
    const methods = [...source.matchAll(/\bmethod\s*(?:!==|===|!=|==)\s*['"]([A-Z]+)['"]/gu)].map(match => match[1]);
    expect(methods.length).toBeGreaterThan(0);
    expect([...new Set(methods)].sort()).toEqual(['GET', 'HEAD', 'POST']);
    expect(source).toMatch(/const write = method === 'POST'/u);
    expect(source.match(/bbsHome\.handle\(/gu)).toHaveLength(1);
    expect(source).toMatch(/if \(pathname === OPERATOR_HOME_BBS_PATH\) \{\n\s+if \(write\) await bbsHome\.handle\(/u);
    expect(source.match(/conversation\.handle\(/gu)).toHaveLength(1);
    expect(source).toMatch(/if \(pathname === OPERATOR_CONVERSATION_READ_PATH \|\| pathname === OPERATOR_CONVERSATION_OBSERVE_PATH \|\| pathname === OPERATOR_CONVERSATION_CLOSE_PATH\s+\|\| \(writeMatch && conversation\.writeRoutes\.includes\(writeMatch\.route\)\)\) \{\s+if \(write\) await conversation\.handle\(/u);
    expect(source.match(/handleOperatorWrite\(/gu)).toHaveLength(1);
    expect(source).toMatch(/if \(write\) \{\n\s+if \(writeMatch === null\) \{/u);
  });

  test('pins every inventory pattern to the value the dispatcher matches on', () => {
    const patterns = new Map(OPERATOR_ROUTES.map((route) => [route.id, route.pattern]));
    expect(patterns.size).toBe(OPERATOR_ROUTES.length);
    expect([...patterns.keys()]).toEqual([
      'health',
      'runtime_status',
      'dev_activity',
      'factory_day',
      'repositories',
      'home_bbs',
      'conversation_read',
      'conversation_observe',
      'conversation_close',
      'conversation_feedback',
      'conversation_focus',
      'conversation_shell_open',
      'conversation_shell_end',
      'setup',
      'native_subagents_global',
      'native_subagents_project',
      'repository_onboarding_facts',
      'project_tool_declarations',
      'setup_repair',
      'environment_chat_messages',
      'environment_chat_abort',
      'environment_chat_history',
      'environment_chat',
      'bot_access',
      'board',
      'board_day',
      'board_seats',
      'board_parents',
      'docs_tree',
      'docs_file',
      'direction',
      'feature_tree',
      'pm_thread_read',
      'pm_input_status',
      'pm_approvals_read',
      'pm_unknown_preview',
      'pm_unknown_status',
      'pm_configuration_read',
      'pm_configuration_apply',
      'pm_default_brain_read',
      'pm_default_brain_apply',
      'pm_chat_messages',
      'pm_chat_abort',
      'pm_unknown_dispose',
      'pm_approval_decide',
      'whiteboard_goal',
      'whiteboard_choice',
      'pages_list',
      'page_version',
      'questions',
      'question_answers',
      'settings_agents',
      'settings_report_language',
      'mcp_remove',
      'settings_report_language_write',
      'repository_open',
      'repository_create',
      'repository_setup',
      'repository_documentation_language',
      'repository_documentation_language_write',
      'repository_project_profile',
      'repository_project_profile_write',
      'settings_agents_write',
      'settings_seats',
      'settings_seat_overrides',
      'quota',
      'machines',
      'machine_load',
      'settings_seats_write',
      'settings_seat_overrides_write',
      'settings_seat_overrides_revoke',
      'architecture_modules',
      'architecture_module',
      'architecture_history',
      'architecture_refactor',
      'architecture_map',
      'architecture_drift',
      'architecture_docs_status',
      'architecture_docs_runs',
      'architecture_docs_run',
    ]);
    expect(patterns.get('health')).toBe(OPERATOR_HEALTH_PATH);
    expect(patterns.get('runtime_status')).toBe(OPERATOR_RUNTIME_STATUS_PATH);
    expect(patterns.get('dev_activity')).toBe(OPERATOR_DEV_ACTIVITY_PATH);
    expect(OPERATOR_ROUTES.find(route => route.id === 'dev_activity')).toEqual({ id: 'dev_activity', method: 'GET', pattern: '/api/v1/dev-activity', write: false });
    expect(patterns.get('repositories')).toBe(OPERATOR_REPOSITORIES_PATH);
    expect(OPERATOR_ROUTES.find(route => route.id === 'repositories')).toEqual({ id: 'repositories', method: 'GET', pattern: '/api/v1/repositories', write: false });
    expect(OPERATOR_ROUTES.find(route => route.id === 'home_bbs')).toEqual({ id: 'home_bbs', method: 'POST', pattern: OPERATOR_HOME_BBS_PATH, write: false });
    expect(OPERATOR_CONVERSATION_READ_PATH).toBe('/api/v1/conversation/read');
    expect(OPERATOR_CONVERSATION_CLOSE_PATH).toBe('/api/v1/conversation/close');
    expect(OPERATOR_CONVERSATION_FEEDBACK_ROUTE).toEqual(/^\/api\/v1\/conversation\/feedback$/u);
    expect(OPERATOR_CONVERSATION_FOCUS_ROUTE).toEqual(/^\/api\/v1\/conversation\/focus$/u);
    expect(OPERATOR_ROUTES.filter(route => route.id.startsWith('conversation_'))).toEqual([
      { id: 'conversation_read', method: 'POST', pattern: OPERATOR_CONVERSATION_READ_PATH, write: false },
      { id: 'conversation_observe', method: 'POST', pattern: OPERATOR_CONVERSATION_OBSERVE_PATH, write: false },
      { id: 'conversation_close', method: 'POST', pattern: OPERATOR_CONVERSATION_CLOSE_PATH, write: false },
      { id: 'conversation_feedback', method: 'POST', pattern: OPERATOR_CONVERSATION_FEEDBACK_ROUTE.source, write: true },
      { id: 'conversation_focus', method: 'POST', pattern: OPERATOR_CONVERSATION_FOCUS_ROUTE.source, write: true },
      { id: 'conversation_shell_open', method: 'POST', pattern: OPERATOR_CONVERSATION_SHELL_OPEN_ROUTE.source, write: true },
      { id: 'conversation_shell_end', method: 'POST', pattern: OPERATOR_CONVERSATION_SHELL_END_ROUTE.source, write: true },
    ]);
    expect(patterns.get('setup')).toBe(OPERATOR_SETUP_PATH);
    expect(OPERATOR_ROUTES.find(route=>route.id==='setup_repair')).toEqual({id:'setup_repair',method:'POST',pattern:SETUP_REPAIR_ROUTE.source,write:true});
    expect(OPERATOR_ROUTES.find(route => route.id === 'setup')).toEqual({ id: 'setup', method: 'GET', pattern: '/api/v1/setup', write: false });
    expect(OPERATOR_ROUTES.find(route => route.id === 'environment_chat_messages')).toEqual({ id: 'environment_chat_messages', method: 'POST', pattern: OPERATOR_ENVIRONMENT_CHAT_MESSAGES_ROUTE.source, write: true });
    expect(OPERATOR_ROUTES.find(route => route.id === 'environment_chat_abort')).toEqual({ id: 'environment_chat_abort', method: 'POST', pattern: OPERATOR_ENVIRONMENT_CHAT_ABORT_ROUTE.source, write: true });
    expect(OPERATOR_ROUTES.find(route => route.id === 'environment_chat_history')).toEqual({ id: 'environment_chat_history', method: 'POST', pattern: OPERATOR_ENVIRONMENT_CHAT_HISTORY_PATH, write: false });
    expect(OPERATOR_ROUTES.find(route => route.id === 'environment_chat')).toEqual({ id: 'environment_chat', method: 'GET', pattern: OPERATOR_ENVIRONMENT_CHAT_SESSION_ROUTE.source, write: false });
    expect(OPERATOR_ROUTES.filter(route => ['pm_thread_read','pm_input_status','pm_approvals_read','pm_configuration_read','pm_configuration_apply','pm_default_brain_read','pm_default_brain_apply','pm_approval_decide','pm_unknown_preview','pm_unknown_status','pm_unknown_dispose'].includes(route.id))).toEqual([
      { id: 'pm_thread_read', method: 'POST', pattern: OPERATOR_PM_THREAD_READ_ROUTE.source, write: false },
      { id: 'pm_input_status', method: 'POST', pattern: OPERATOR_PM_INPUT_STATUS_ROUTE.source, write: false },
      { id: 'pm_approvals_read', method: 'POST', pattern: OPERATOR_PM_APPROVALS_READ_ROUTE.source, write: false },
      {id:'pm_unknown_preview',method:'POST',pattern:OPERATOR_PM_UNKNOWN_PREVIEW_ROUTE.source,write:false},
      {id:'pm_unknown_status',method:'POST',pattern:OPERATOR_PM_UNKNOWN_STATUS_ROUTE.source,write:false},
      { id: 'pm_configuration_read', method: 'POST', pattern: OPERATOR_PM_CONFIGURATION_READ_ROUTE.source, write: false },
      { id: 'pm_configuration_apply', method: 'POST', pattern: OPERATOR_PM_CONFIGURATION_APPLY_ROUTE.source, write: true },
      { id: 'pm_default_brain_read', method: 'POST', pattern: OPERATOR_PM_DEFAULT_BRAIN_READ_ROUTE.source, write: false },
      { id: 'pm_default_brain_apply', method: 'POST', pattern: OPERATOR_PM_DEFAULT_BRAIN_APPLY_ROUTE.source, write: true },
      {id:'pm_unknown_dispose',method:'POST',pattern:OPERATOR_PM_UNKNOWN_DISPOSE_ROUTE.source,write:true},
      { id: 'pm_approval_decide', method: 'POST', pattern: OPERATOR_PM_APPROVAL_DECIDE_ROUTE.source, write: true },
    ]);
    expect(OPERATOR_ROUTES.filter(route => route.id.startsWith('pm_chat') || route.id.startsWith('whiteboard'))).toEqual([
      { id: 'pm_chat_messages', method: 'POST', pattern: OPERATOR_PM_CHAT_MESSAGES_ROUTE.source, write: true },
      { id: 'pm_chat_abort', method: 'POST', pattern: OPERATOR_PM_CHAT_ABORT_ROUTE.source, write: true },
      { id: 'whiteboard_goal', method: 'POST', pattern: OPERATOR_WHITEBOARD_GOAL_ROUTE.source, write: true },
      { id: 'whiteboard_choice', method: 'POST', pattern: OPERATOR_DIRECTION_CHOICE_ROUTE.source, write: true },
    ]);
    expect(patterns.get('bot_access')).toBe(OPERATOR_BOT_ACCESS_PATH);
    expect(OPERATOR_ROUTES.find(route => route.id === 'bot_access')).toEqual({ id: 'bot_access', method: 'GET', pattern: '/api/v1/bot-access', write: false });
    expect(OPERATOR_ROUTES.find(route => route.id === 'board')).toEqual({ id: 'board', method: 'GET', pattern: OPERATOR_BOARD_ROUTE.source, write: false });
    expect(OPERATOR_ROUTES.find(route => route.id === 'board_seats')).toEqual({ id: 'board_seats', method: 'GET', pattern: OPERATOR_BOARD_SEATS_ROUTE.source, write: false });
    expect(OPERATOR_ROUTES.find(route => route.id === 'board_parents')).toEqual({ id: 'board_parents', method: 'GET', pattern: OPERATOR_BOARD_PARENTS_ROUTE.source, write: false });
    expect(patterns.get('docs_tree')).toBe(OPERATOR_DOCS_TREE_ROUTE.source);
    expect(patterns.get('docs_file')).toBe(OPERATOR_DOCS_FILE_ROUTE.source);
    expect(patterns.get('pages_list')).toBe(OPERATOR_PAGES_ROUTE.source);
    expect(patterns.get('page_version')).toBe(OPERATOR_PAGE_VERSION_ROUTE.source);
    expect(OPERATOR_ROUTES.filter(route => route.id === 'pages_list' || route.id === 'page_version').every(route => route.method === 'GET' && !route.write)).toBe(true);
    expect(OPERATOR_ROUTES.filter(route => route.id.startsWith('docs_')).every(route => route.method === 'GET' && !route.write)).toBe(true);
    expect(OPERATOR_ROUTES.find(route => route.id === 'settings_agents')).toEqual({ id: 'settings_agents', method: 'GET', pattern: OPERATOR_SETTINGS_AGENTS_PATH, write: false });
    expect(OPERATOR_ROUTES.find(route => route.id === 'settings_agents_write')).toEqual({ id: 'settings_agents_write', method: 'POST', pattern: OPERATOR_SETTINGS_AGENTS_ROUTE.source, write: true });
    expect(OPERATOR_ROUTES.find(route => route.id === 'settings_seats')).toEqual({ id: 'settings_seats', method: 'GET', pattern: OPERATOR_SETTINGS_SEATS_PATH, write: false });
    expect(OPERATOR_ROUTES.find(route => route.id === 'settings_seat_overrides')).toEqual({ id: 'settings_seat_overrides', method: 'GET', pattern: OPERATOR_SETTINGS_SEAT_OVERRIDES_PATH, write: false });
    expect(OPERATOR_ROUTES.find(route => route.id === 'quota')).toEqual({ id: 'quota', method: 'GET', pattern: OPERATOR_QUOTA_PATH, write: false });
    expect(OPERATOR_ROUTES.find(route => route.id === 'settings_seats_write')).toEqual({ id: 'settings_seats_write', method: 'POST', pattern: OPERATOR_SETTINGS_SEATS_ROUTE.source, write: true });
    expect(OPERATOR_ROUTES.find(route => route.id === 'settings_seat_overrides_write')).toEqual({ id: 'settings_seat_overrides_write', method: 'POST', pattern: OPERATOR_SETTINGS_SEAT_OVERRIDES_ROUTE.source, write: true });
    expect(OPERATOR_ROUTES.find(route => route.id === 'settings_seat_overrides_revoke')).toEqual({ id: 'settings_seat_overrides_revoke', method: 'POST', pattern: OPERATOR_SETTINGS_SEAT_OVERRIDES_REVOKE_ROUTE.source, write: true });
    expect(patterns.get('architecture_modules')).toBe(OPERATOR_ARCHITECTURE_MODULES_ROUTE.source);
    expect(patterns.get('architecture_module')).toBe(OPERATOR_ARCHITECTURE_MODULE_ROUTE.source);
    expect(OPERATOR_ROUTES.find(route => route.id === 'architecture_history')).toEqual({ id: 'architecture_history', method: 'GET', pattern: OPERATOR_ARCHITECTURE_HISTORY_ROUTE.source, write: false });
    expect(OPERATOR_ROUTES.find(route => route.id === 'architecture_refactor')).toEqual({ id: 'architecture_refactor', method: 'GET', pattern: OPERATOR_ARCHITECTURE_REFACTOR_ROUTE.source, write: false });
    expect(OPERATOR_ROUTES.find(route => route.id === 'architecture_map')).toEqual({ id: 'architecture_map', method: 'GET', pattern: OPERATOR_ARCHITECTURE_MAP_ROUTE.source, write: false });
    expect(patterns.get('architecture_drift')).toBe(OPERATOR_ARCHITECTURE_DRIFT_ROUTE.source);
    expect(patterns.has('architecture_repairs')).toBe(false);
    expect(patterns.has('architecture_repair')).toBe(false);

    expect(OPERATOR_REPOSITORIES_PATH.startsWith(OPERATOR_API_PATH_PREFIX)).toBe(true);
  });
});
