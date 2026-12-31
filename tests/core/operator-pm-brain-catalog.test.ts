import { expect, test } from 'bun:test';
import { generatePmBrainCatalog } from '../../scripts/build-pm-brain-catalog';
import { readPmBrainCatalog } from '../../src/core/operator/pm-brain-catalog';
import generated from '../../src/core/operator/pm-brain-catalog.generated.json';

test('the published projection matches the actual pinned OAR metadata, with every catalog group represented', async () => {
  expect(JSON.parse(await generatePmBrainCatalog())).toEqual(generated);
  const result = readPmBrainCatalog();
  expect(result.source).toBe('@botiverse/oar');
  expect(result.version).toBe('0.161.0');
  expect(result.eligibility).toBe('not_checked');
  expect(result.entries).toHaveLength(26);
  expect(new Set(result.entries.map(entry => entry.id)).size).toBe(26);
  expect(result.entries.filter(entry => entry.group === 'default')).toHaveLength(15);
  expect(result.entries.filter(entry => entry.group === 'community')).toHaveLength(9);
  expect(result.entries.filter(entry => entry.group === 'opt_in').map(entry => entry.id)).toEqual(['cursor', 'pi-durable']);
  expect(result.entries.find(entry => entry.id === 'cybion')).toMatchObject({ group: 'community', deployment: 'host_configuration' });
  expect(result.entries.every(entry => Object.keys(entry).sort().join(',') === 'deployment,group,id,label')).toBe(true);
});
