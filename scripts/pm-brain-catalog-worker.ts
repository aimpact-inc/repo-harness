/** Development/build only. The caller starts this in an isolated directory
 * with an empty native user configuration and no credential environment.
 * Read metadata, never installation/session/credential/model/usage methods.
 */
import { defaultRuntimes, runtimeBrands, type Runtime } from '@botiverse/oar';
import * as community from '@botiverse/oar/community';
import { readFileSync } from 'node:fs';
import { isAgentRuntimeId } from '../src/core/board/seats-dispatch/agents-settings';
import type { PmBrainCatalog, PmBrainCatalogEntry } from '../src/core/operator/pm-brain-catalog';
import manifest from '../package.json';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.resolve('@botiverse/oar')), 'utf8')) as { name: string; version: string; license: string };
if (pkg.name !== '@botiverse/oar' || pkg.version !== manifest.devDependencies['@botiverse/oar'] || pkg.license !== 'Apache-2.0') throw new Error('Pinned OAR identity mismatch');
const entries: PmBrainCatalogEntry[] = [];
const add = (id: string, label: string, group: PmBrainCatalogEntry['group'], deployment: PmBrainCatalogEntry['deployment']) => {
  if (!isAgentRuntimeId(id) || !label || entries.some(entry => entry.id === id)) throw new Error('OAR catalog identity invalid');
  entries.push({ id, label, group, deployment });
};
for (const runtime of defaultRuntimes.list()) add(runtime.id, runtime.brand.name, 'default', 'adapter_in_package');
// OAR 0.161.0 exposes Cursor and Pi Durable through host-supplied optional
// SDKs. Their official brands are data; no SDK needs to be imported.
for (const [id, brand] of Object.entries(runtimeBrands)) {
  if (!entries.some(entry => entry.id === id)) add(id, brand.name, 'opt_in', 'host_dependency');
}
// The pinned community exports are factory constructors. The zero-argument
// factories only construct a descriptor (their operations are lazy). A
// parameterized factory needs a distinct catalog description: Cybion's
// official factory requires a deployment baseUrl and apiKey, so never invoke
// it with dummy or real credentials just to discover its static ID/name.
// Reject any new parameterized export until its own metadata is reviewed.
for (const [name, factory] of Object.entries(community)) {
  if (typeof factory !== 'function') throw new Error('Unexpected OAR community export: ' + name);
  if (factory === community.createCybionRuntime) {
    add('cybion', 'Cybion', 'community', 'host_configuration');
    continue;
  }
  if (factory.length !== 0) throw new Error('OAR community descriptor needs configuration: ' + name);
  const runtime = (factory as () => Runtime)();
  add(runtime.id, runtime.brand.name, 'community', 'adapter_in_package');
}
entries.sort((a, b) => a.id.localeCompare(b.id, 'en'));
const catalog: PmBrainCatalog = { protocol: 1, kind: 'pm_brain_catalog', source: '@botiverse/oar', version: pkg.version, eligibility: 'not_checked', entries };
console.log(JSON.stringify(catalog, null, 2));
