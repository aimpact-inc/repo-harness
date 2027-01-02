import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { activateFreshAuditFixture } from '../helpers/read-operator-audit';
import { decodePmDefaultBrainDiscovery, decodePmDefaultBrainResult, PM_DEFAULT_BRAIN_PATH } from '../../src/core/operator/pm-default-brain';
import { applyPmDefaultBrain, pmDefaultBrainWriteRoute, readPmDefaultBrain } from '../../src/effects/operator/pm-default-brain-route';
import { startOperatorServer } from '../../src/effects/operator/server';

const brain = { harness: 'claude', model: 'claude-sonnet' };
const other = { harness: 'pi', model: 'fixture/model' };
const choices = [{ ...brain, preferred: true }, { ...other, preferred: false }];
function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'rh-default-brain-')));
  const env = { ...process.env, HOME: home, USERPROFILE: home, REPO_HARNESS_HOME: join(home, '.repo-harness') };
  activateFreshAuditFixture(env);
  const file = join(home, '.repo-harness', 'config.json');
  mkdirSync(join(home, '.repo-harness'), { recursive: true });
  return { home, env, file, close: () => rmSync(home, { recursive: true, force: true }) };
}

test('default PM Brain is local, explicit, preserves unrelated bytes and refuses stale or unavailable choices', async () => {
  const f = fixture();
  try {
    expect(readPmDefaultBrain(f.env)).toEqual({ brain: null, revision: 'absent' });
    writeFileSync(f.file, '{\r\n  "user_setting" : {"scale":0.00}\r\n}\r\n');
    expect(readPmDefaultBrain(f.env).revision).toBe('absent');
    await expect(applyPmDefaultBrain({ expected_revision:'absent', brain }, f.env, async () => [])).rejects.toMatchObject({ code: 'brain_unavailable' });
    const chosen = await applyPmDefaultBrain({ expected_revision:'absent', brain }, f.env, async cwd => {
      expect(cwd).toBe(f.home);
      return choices;
    });
    expect(decodePmDefaultBrainResult(chosen)).toEqual(chosen);
    expect(chosen.changed).toBe(true);
    expect(readFileSync(f.file, 'utf8')).toContain('"user_setting" : {"scale":0.00}');
    expect(readPmDefaultBrain(f.env)).toEqual({ brain, revision: chosen.revision });
    // Unrelated settings are not an artificial default-brain conflict.
    const local = JSON.parse(readFileSync(f.file, 'utf8'));
    writeFileSync(f.file, JSON.stringify({ ...local, another: true }));
    const updated = await applyPmDefaultBrain({ expected_revision:chosen.revision, brain:other }, f.env, async () => choices);
    expect(updated.changed).toBe(true);
    expect(JSON.parse(readFileSync(f.file,'utf8'))).toEqual({ ...local, another:true, pm_default_brain:other });
    const bytes = readFileSync(f.file, 'utf8');
    await expect(applyPmDefaultBrain({ expected_revision:chosen.revision, brain }, f.env, async () => choices)).rejects.toMatchObject({ code: 'revision_conflict' });
    await expect(applyPmDefaultBrain({ expected_revision:updated.revision, brain }, {...f.env, REPO_HARNESS_SEAT:'worker'}, async () => choices)).rejects.toMatchObject({ code: 'owner_required' });
    expect(readFileSync(f.file,'utf8')).toBe(bytes);
    writeFileSync(f.file, '{"pm_default_brain":{"unknown":true},"keep":9}');
    await expect(applyPmDefaultBrain({expected_revision:'absent',brain},f.env,async()=>choices)).rejects.toMatchObject({code:'config_invalid'});
    expect(readFileSync(f.file,'utf8')).toBe('{"pm_default_brain":{"unknown":true},"keep":9}');
  } finally { f.close(); }
});

test('native default PM Brain route validates owner channel and audited replay without redoing discovery', async () => {
  const f = fixture();
  let probes = 0;
  const server = await startOperatorServer({host:'127.0.0.1',port:0,env:f.env,write_routes:[pmDefaultBrainWriteRoute(f.env,async()=>{probes++;return choices;})]});
  try {
    const path = server.url + PM_DEFAULT_BRAIN_PATH;
    const post = (suffix: string, body: unknown, headers: Record<string,string> = {}) => fetch(path + suffix, {method:'POST',headers:{'content-type':'application/json','x-repo-harness-write-token':server.write_token,...headers},body:JSON.stringify(body)});
    expect((await fetch(path+'/read')).status).toBe(405);
    expect((await post('/read',{}, {origin:server.url})).status).toBe(403);
    expect((await post('/read',{}, {'x-repo-harness-write-token':'wrong'})).status).toBe(403);
    expect((await post('/read',{extra:true})).status).toBe(400);
    const initial = decodePmDefaultBrainDiscovery(await (await post('/read',{})).json());
    expect(initial).toEqual({brain:null,revision:'absent',choices:[],runtimes:[]});
    const request = {request_id:randomUUID(),expected_revision:initial.revision,brain};
    expect((await post('/apply',request,{origin:server.url})).status).toBe(403);
    expect((await post('/apply',{...request,permissions:'none'})).status).toBe(400);
    const first = await post('/apply',request);
    expect(first.status).toBe(200);
    const result = decodePmDefaultBrainResult(await first.json());
    expect(result).toMatchObject({changed:true,brain});
    const replay = await post('/apply',request);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(result);
    expect(probes).toBe(1);
    expect((await post('/apply',{...request,request_id:randomUUID()})).status).toBe(409);
    expect(probes).toBe(1);
    expect(decodePmDefaultBrainDiscovery(await (await post('/read',{})).json()).brain).toEqual(brain);
    expect(() => decodePmDefaultBrainDiscovery({brain,revision:'absent',choices:[],runtimes:[]})).toThrow();
  } finally { await server.close(); f.close(); }
});
