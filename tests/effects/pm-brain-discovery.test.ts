import { expect, test } from 'bun:test';
import { discoverPmBrainChoices } from '../../src/effects/operator/oar-pm-brain';

test('connect choices come from available installed process runtimes, excluding unavailable, disabled and incompatible models', async () => {
  const runtime = (id: string, overrides: Record<string, unknown> = {}) => ({
    id, execution: 'process', installation: async () => ({kind: 'available'}),
    listModels: async () => ({kind: 'ok', models: [{id: 'found', default: true}, {id: 'disabled', disabled: true}, {id: 'other'}]}),
    ...overrides,
  });
  const sdk = {
    defaultRuntimes: {list: () => [
      runtime('claude'), runtime('missing', {installation: async () => ({kind: 'not_found'})}),
      runtime('local', {execution: 'in-process'}), runtime('incompatible'), runtime('logged-out', {listModels: async () => ({kind: 'unauthenticated'})}),
      runtime('single', {listModels: async () => ({kind: 'ok', models: [{id: 'one'}]})}),
    ]},
    installedSessionCapabilities: (r: {id: string}) => ({mcpTransports: r.id === 'incompatible' ? ['stdio'] : ['http']}),
  } as unknown as NonNullable<Parameters<typeof discoverPmBrainChoices>[3]>;
  expect(await discoverPmBrainChoices(process.cwd(), process.env, new AbortController().signal, sdk)).toEqual([
    {harness: 'claude', model: 'found', preferred: true},
    {harness: 'single', model: 'one', preferred: true},
    {harness: 'claude', model: 'other', preferred: false},
  ]);
});
