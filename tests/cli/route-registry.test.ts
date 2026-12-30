import { describe, expect, test } from 'bun:test';
import {
  ROUTES,
  getRoute,
  routeSupportsHost,
  routesForHost,
  type HookEvent,
} from '../../src/cli/hook/route-registry';
import { getHandlerForRoute } from '../../src/cli/hook/handler-registry';

function matchers(event: HookEvent): (string | undefined)[] {
  return ROUTES.filter((route) => route.event === event).map((route) => route.matcher);
}

describe('typed hook route registry', () => {
  test('routes are frozen, ordered, and carry no legacy script field', () => {
    expect(Object.isFrozen(ROUTES)).toBe(true);
    expect(ROUTES).toHaveLength(10);
    for (const route of ROUTES) {
      expect(Object.isFrozen(route)).toBe(true);
      expect('scripts' in route).toBe(false);
      expect(typeof route.handler).toBe('string');
    }
  });

  test('host-scoped route views preserve the public adapter contract', () => {
    expect(routesForHost('codex').map((route) => `${route.event}.${route.routeId}`)).toEqual([
      'SessionStart.default',
      'PreToolUse.edit',
      'UserPromptSubmit.inbox',
      'SubagentStart.context',
      'Stop.default',
    ]);
    expect(routesForHost('claude').map((route) => `${route.event}.${route.routeId}`)).toEqual([
      'SessionStart.default',
      'PreToolUse.edit',
      'PreToolUse.subagent',
      'PreToolUse.bash',
      'PreToolUse.question',
      'UserPromptSubmit.inbox',
      'Stop.default',
      'PostToolBatch.mail-hint',
    ]);
    expect(routesForHost('pi').map((route) => `${route.event}.${route.routeId}`)).toEqual([
      'SessionStart.default',
      'PreToolUse.edit',
      'PreToolUse.bash',
      'PreToolUse.question',
      'UserPromptSubmit.inbox',
      'Stop.default',
    ]);
    expect(routeSupportsHost(getRoute('SubagentStart', 'context')!, 'codex')).toBe(true);
    expect(routeSupportsHost(getRoute('SubagentStart', 'context')!, 'claude')).toBe(false);
    expect(routeSupportsHost(getRoute('PreToolUse', 'question')!, 'claude')).toBe(true);
    expect(routeSupportsHost(getRoute('PreToolUse', 'question')!, 'pi')).toBe(true);
    expect(routeSupportsHost(getRoute('PreToolUse', 'question')!, 'codex')).toBe(false);
    expect(routeSupportsHost(getRoute('PreToolUse', 'question')!, 'antigravity')).toBe(true);
    expect(getRoute('PreToolUse', 'seat-tools')).toMatchObject({ hosts: ['antigravity'], handler: 'antigravity-seat-tools' });
    const postToolBatch = getRoute('PostToolBatch', 'mail-hint');
    expect(postToolBatch).toMatchObject({ hosts: ['claude'], handler: 'mail-hint', silentOnError: true });
    expect(postToolBatch?.matcher).toBeUndefined();
    expect(postToolBatch?.failClosed).toBeUndefined();
    expect(routeSupportsHost(postToolBatch!, 'claude')).toBe(true);
    expect(routeSupportsHost(postToolBatch!, 'codex')).toBe(false);
    expect(routeSupportsHost(postToolBatch!, 'pi')).toBe(false);
    expect(routeSupportsHost(postToolBatch!, 'antigravity')).toBe(false);
  });

  test('matcher partitions remain disjoint', () => {
    expect(matchers('PreToolUse')).toEqual(['Edit|Write', 'Agent', 'Bash', 'AskUserQuestion', undefined]);
  });

  test('every route has exactly one exhaustive typed handler binding', () => {
    expect(new Set(ROUTES.map((route) => `${route.event}.${route.routeId}`)).size).toBe(10);
    for (const route of ROUTES) expect(getHandlerForRoute(route).id).toBe(route.handler);
  });

  test('each subagent route binds its own handler', () => {
    expect([
      getRoute('PreToolUse', 'subagent'),
      getRoute('SubagentStart', 'context'),
    ].map((route) => route?.handler)).toEqual([
      'return-channel',
      'subagent-context',
    ]);
  });

  test('only the edit, Bash, and Antigravity seat tool guards fail closed', () => {
    expect(ROUTES.filter((route) => route.failClosed).map((route) => `${route.event}.${route.routeId}`))
      .toEqual(['PreToolUse.edit', 'PreToolUse.bash', 'PreToolUse.seat-tools']);
  });

  test('events and unknown tuples stay stable', () => {
    expect([...new Set(ROUTES.map((route) => route.event))]).toEqual([
      'SessionStart',
      'PreToolUse',
      'UserPromptSubmit',
      'SubagentStart',
      'Stop',
      'PostToolBatch',
    ]);
    expect(getRoute('Stop', 'edit')).toBeUndefined();
    expect(getRoute('SessionStart', 'edit')).toBeUndefined();
    expect(getRoute('SubagentStop', 'default')).toBeUndefined();
  });
});
