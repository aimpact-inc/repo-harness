import { expect, test } from 'bun:test';
import { createPmConfigurationForm, pmDraftRequest, type PmConfigurationFormState, type PmConfigurationPorts } from '../../desktop/app/features/environment/pm-configuration-form';
import { projectPmConfigRevision, type ProjectPmSettingsView, type ProjectPmSettingsRequest } from '../../src/core/board/pm-configuration';
import { sha256Prefixed } from '../../src/core/evidence/sha256';
const brains = [{harness:'pi',model:'fixture/model'}, {harness:'future-runtime',model:'future-model'}];
const initial = (project: string): ProjectPmSettingsView => ({registration_id:project,repository_id:'101',github:'example/pm',config_revision:sha256Prefixed(project),pm_config_revision:null,pm:null});
function configured(project: string, request: ProjectPmSettingsRequest): ProjectPmSettingsView {
  const pm = {repository:'example/pm',repository_database_id:101,pm_id:'pm-101',bot_id:null,brains:request.brains};
  return {...initial(project),config_revision:sha256Prefixed(project+JSON.stringify(pm)),pm_config_revision:projectPmConfigRevision(pm),pm};
}
test('owner can configure arbitrary ordered choices, validate duplicates and verify exact saved receipt using current readback', async () => {
  let current = initial('repo_a');
  let state!: PmConfigurationFormState;
  const calls: ProjectPmSettingsRequest[] = [];
  const ports: PmConfigurationPorts = {
    read: async () => current,
    apply: async (id, request) => { expect(id).toBe('repo_a'); calls.push(request); current=configured(id,request); return {state:'ok',value:{...current,changed:true}}; },
  };
  const form=createPmConfigurationForm(ports,next=>state=next);
  await form.load('repo_a');
  expect(pmDraftRequest(state)).toBeNull();
  form.add(); form.edit(state.rows[0]!.key,'harness','pi'); form.edit(state.rows[0]!.key,'model','fixture/model');
  form.add(); const second=state.rows[1]!.key; form.edit(second,'harness','pi'); form.edit(second,'model','fixture/model');
  expect(pmDraftRequest(state)).toBeNull();
  await form.save(); expect(calls).toHaveLength(0);
  form.edit(second,'harness','future-runtime'); form.edit(second,'model','future-model'); form.move(second,-1);
  const token=current.config_revision;
  await form.save();
  expect(calls).toEqual([{expected_revision:token,brains:[brains[1],brains[0]]}]);
  expect(state.phase).toBe('saved');
  expect(state.view?.config_revision).toEqual(current.config_revision);
  expect(state.rows.map(({harness,model})=>({harness,model}))).toEqual([brains[1],brains[0]]);
  form.remove(state.rows[1]!.key);
  await form.save();
  expect(calls[1]?.expected_revision).not.toEqual(token);
});
test('uncertain writes never replay or mark saved, use current readback token only; unreadable disables editing', async () => {
  let current: ProjectPmSettingsView|null=initial('repo_a'); let state!:PmConfigurationFormState; let writes=0;
  const form=createPmConfigurationForm({
    read: async()=>current,
    apply:async(id, request)=>{writes++; current=configured(id,request); return {state:'unreachable'};},
  },next=>state=next);
  await form.load('repo_a'); form.add(); const key=state.rows[0]!.key; form.edit(key,'harness','pi'); form.edit(key,'model','fixture/model');
  await form.save(); expect(writes).toBe(1); expect(state.phase).toBe('not_confirmed'); expect(state.view?.config_revision).toEqual(current.config_revision);
  current=null; await form.load('repo_a'); expect(state.phase).toBe('unavailable'); expect(pmDraftRequest(state)).toBeNull();
  form.add(); await form.save(); expect(writes).toBe(1);
});
test('late read from previous project never swaps clone or overwrites current draft', async () => {
  let state!:PmConfigurationFormState;
  let finish!: (value:ProjectPmSettingsView)=>void;
  const old = new Promise<ProjectPmSettingsView>(resolve=>finish=resolve);
  const form=createPmConfigurationForm({
    read: async(id)=>id==='repo_a'? old:initial(id),
    apply: async(id,request)=>({state:'ok',value:{...configured(id,request),changed:true}}),
  },next=>state=next);
  const reading=form.load('repo_a'); await form.load('repo_b'); form.add(); finish(initial('repo_a')); await reading;
  expect(state.project).toBe('repo_b'); expect(state.view?.registration_id).toBe('repo_b'); expect(state.rows).toHaveLength(1);
  form.dispose();
});
test('successful response with later different current revision is not advertised as saved',async()=>{
  let current=initial('repo_a'); let state!:PmConfigurationFormState;
  const form=createPmConfigurationForm({read:async()=>current,apply:async(id,request)=>{
    const receipt=configured(id,request); current=configured(id,{...request,brains}); return {state:'ok',value:{...receipt,changed:true}};
  }},next=>state=next);
  await form.load('repo_a'); form.add(); const key=state.rows[0]!.key; form.edit(key,'harness','pi'); form.edit(key,'model','fixture/model');
  await form.save(); expect(state.phase).toBe('not_confirmed'); expect(state.rows).toHaveLength(2);
});

test('in-flight save from previous project never replaces the selected clone after switch', async () => {
  let state!: PmConfigurationFormState;
  let finish!: () => void;
  const waiting=new Promise<void>(resolve=>finish=resolve);
  const reads:string[]=[];
  const form=createPmConfigurationForm({
    read:async id=>{reads.push(id);return initial(id);},
    apply:async(id,request)=>{await waiting;return {state:'ok',value:{...configured(id,request),changed:true}};},
  },next=>state=next);
  await form.load('repo_a'); form.add(); const key=state.rows[0]!.key; form.edit(key,'harness','pi');form.edit(key,'model','fixture/model');
  const saving=form.save(); expect(state.phase).toBe('saving');
  await form.load('repo_b'); form.add(); finish();await saving;
  expect(reads).toEqual(['repo_a','repo_b']);
  expect(state.project).toBe('repo_b'); expect(state.view?.registration_id).toBe('repo_b');expect(state.rows).toHaveLength(1);
});
