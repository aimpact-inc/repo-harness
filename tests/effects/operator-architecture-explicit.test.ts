import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { architectureDocsRunsWriteRoute } from '../../src/effects/operator/architecture-docs-route';
import { claudeArchitectureDocsRuntime, createArchitectureDocsHost, type ArchitectureDocsRunDispatchInput } from '../../src/effects/operator/architecture-docs-host';

const repository_id='repo_0123456789abcdef';
test('explicit architecture model authoring resolves registered scope and supports only the implemented native adapter, not RH runtime settings', async()=>{
  const dispatched: ArchitectureDocsRunDispatchInput[]=[];
  const route=architectureDocsRunsWriteRoute({
    host:()=>({activeRunId:()=>null,view:()=>null,close:async()=>{},dispatch:async input=>{dispatched.push(input);return {run_id:randomUUID(),mode:'agent'};}}),
    resolve_repository_path:id=>id===repository_id?'/registered/project':null,
  });
  expect((await route.decode({repository_id,action:'bootstrap_model'},[]).execute(randomUUID())).status).toBe(202);
  expect(dispatched).toEqual([{repository_id,repository_path:'/registered/project',action:'bootstrap_model',runtime:'claude'}]);
  await expect(route.decode({repository_id,action:'refresh_docs',runtime:'codex'},[]).execute(randomUUID())).rejects.toMatchObject({code:'runtime_not_supported'});
  await expect(route.decode({repository_id:'repo_fedcba9876543210',action:'refresh_docs'},[]).execute(randomUUID())).rejects.toMatchObject({code:'repository_not_found'});
  expect(dispatched).toHaveLength(1);
});

test('actual absent native executable refuses before preparing a worktree or accepting a run', async()=>{
  const home=mkdtempSync(join(tmpdir(),'rh-arch-explicit-no-claude-'));
  const host=createArchitectureDocsHost({env:{HOME:home,USERPROFILE:home,PATH:home},runtime:claudeArchitectureDocsRuntime});
  try {
    await expect(host.dispatch({repository_id,repository_path:home,action:'bootstrap_model',runtime:'claude'})).rejects.toMatchObject({code:'runtime_unavailable'});
    expect(host.activeRunId(repository_id)).toBeNull();
  } finally {await host.close();rmSync(home,{recursive:true,force:true});}
});
