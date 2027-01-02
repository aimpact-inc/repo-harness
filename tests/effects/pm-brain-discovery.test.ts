import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test } from 'bun:test';
import { discoverPmBrainChoices, discoverPmBrainInventory, decodeNativePiModels } from '../../src/effects/operator/oar-pm-brain';

test('connect choices come from available installed process runtimes, excluding unavailable, disabled and incompatible models', async () => {
  const runtime = (id: string, overrides: Record<string, unknown> = {}) => ({
    id, execution: 'process', installation: async () => ({kind: 'available', via: 'executable', command: '/fixture/agent'}),
    listModels: async () => ({kind: 'ok', models: [{id: 'found', default: true}, {id: 'disabled', disabled: true}, {id: 'other'}]}),
    ...overrides,
  });
  const sdk = {
    defaultRuntimes: {list: () => [
      runtime('claude'), runtime('missing', {installation: async () => ({kind: 'not_found'})}),
      runtime('local', {execution: 'in_process', installation: async () => ({kind:'available',via:'bundled'})}), runtime('incompatible'),
      runtime('antigravity', {listModels: async()=>({kind:'ok',models:[{id:'seat-model'}]})}),
      runtime('unsupported', {installation: async()=>({kind:'unsupported',code:'version_unsupported'})}),
      runtime('unverified', {installation: async()=>{throw new Error('probe failed');}}), runtime('logged-out', {listModels: async () => ({kind: 'unauthenticated'})}),
      runtime('single', {listModels: async () => ({kind: 'ok', models: [{id: 'one'}]})}),
    ]},
    installedSessionCapabilities: (r: {id: string}) => ({mcpTransports: ['incompatible','antigravity'].includes(r.id) ? ['stdio'] : ['http']}),
  } as unknown as NonNullable<Parameters<typeof discoverPmBrainChoices>[3]>;
  const inventory = await discoverPmBrainInventory(process.cwd(), process.env, new AbortController().signal, sdk);
  expect(inventory.runtimes).toEqual(expect.arrayContaining([
    {harness:'claude',installation:'installed',pm_connectable:true,seat_runtime:'claude',seat_models:['found','other']},
    {harness:'antigravity',installation:'installed',pm_connectable:false,seat_runtime:'agy',seat_models:['seat-model']},
    {harness:'missing',installation:'not_found',pm_connectable:false,seat_runtime:null,seat_models:[]},
    {harness:'local',installation:'bundled',pm_connectable:false,seat_runtime:null,seat_models:[]},
    {harness:'unsupported',installation:'unsupported',pm_connectable:false,seat_runtime:null,seat_models:[]},
    {harness:'unverified',installation:'unverified',pm_connectable:false,seat_runtime:null,seat_models:[]},
  ]));
  expect(await discoverPmBrainChoices(process.cwd(), process.env, new AbortController().signal, sdk)).toEqual([
    {harness: 'claude', model: 'found', preferred: true},
    {harness: 'claude', model: 'other', preferred: false},
    {harness: 'single', model: 'one', preferred: false},
  ]);
});

test.skipIf(process.platform === 'win32')('the packed OAR registry omits Pi SDK; direct native Pi list supplies the actual models without starting a session', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rh-pi-model-list-'));
  const calls = join(home,'calls');
  try {
    const bin = join(home,'pi');
    writeFileSync(bin, `#!/bin/sh
printf '%s' "$*" > "${calls}"
if [ "$1" != "--list-models" ]; then exit 9; fi
printf '%s\\n' 'provider model context max-out thinking images' 'example model-1 100K 8K yes no' 'example model-2 200K 16K no yes'
`, {mode:0o755});
    const sdk = {defaultRuntimes:{list:()=>[]},installedSessionCapabilities:()=>({})} as unknown as NonNullable<Parameters<typeof discoverPmBrainChoices>[3]>;
    // The fixture executable is outside the project checkout, as real PM launch requires.
    const inventory = await discoverPmBrainInventory(process.cwd(),{...process.env,HOME:home,PATH:home},new AbortController().signal,sdk);
    expect(readFileSync(calls,'utf8')).toBe('--list-models');
    expect(inventory.choices).toEqual([{harness:'pi',model:'example/model-1',preferred:false},{harness:'pi',model:'example/model-2',preferred:false}]);
    expect(inventory.runtimes).toEqual([{harness:'pi',installation:'installed',pm_connectable:true,seat_runtime:'pi',seat_models:['example/model-1','example/model-2']}]);
    writeFileSync(bin, '#!/bin/sh\necho broken; exit 1\n', {mode:0o755});
    const broken = await discoverPmBrainInventory(process.cwd(),{...process.env,HOME:home,PATH:home},new AbortController().signal,sdk);
    expect(broken.choices).toEqual([]);
    expect(broken.runtimes).toEqual([{harness:'pi',installation:'unverified',pm_connectable:false,seat_runtime:'pi',seat_models:[]}]);
    expect(decodeNativePiModels('provider model context max-out thinking images\nexample model-1 100K 8K yes no\ntruncated')).toEqual([]);
  } finally { rmSync(home,{recursive:true,force:true}); }
});
