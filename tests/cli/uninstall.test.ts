import { createHash } from 'crypto';
import { retireWazaHostSurfaces, versions, withHostConfigTransaction } from '../../src/cli/installer/install-profile';
import { beforeAll, test, expect } from 'bun:test';
import { installStateFixturePath, recordLegacyInstallOwnership, recordPluginSelection, seedGlobalPackageFixture, seedPathRecords, withTempHome } from '../helpers/install-ownership';
import { runInstall } from '../../src/cli/commands/install';
import { ensureHerdrCore } from '../../src/cli/commands/global-runtime';
import { HC_MIN_VERSION } from '../../src/core/terminal/herdr-pin';
import { startFakeHcRelease, writeFakeUserPathPowershell } from '../helpers/fake-hc';
import { jsonFragment } from '../../src/core/host-config/json-fragment';
import { CLAUDE_ROOT_CONFIG_BACKUP } from '../../src/core/host-config/claude-config';
import type { PathCommitted } from '../../src/core/host-config/types';
import { pathRecordHost, pathRecordKey } from '../../src/effects/host-config/path-records';
import { hashManagedTree } from '../../src/effects/managed-tree';
import { appendFileSync, chmodSync, copyFileSync, cpSync, mkdtempSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync, existsSync, readdirSync, symlinkSync, lstatSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, relative } from 'path';
import { spawnSync } from 'child_process';
import { runUserUninstall } from '../../src/cli/installer/uninstall';
import { configurationReceiptPath } from '../../src/cli/installer/configuration-ownership';
import { migrateCodexConfigRecords, planCodexConfigMigration } from '../../src/cli/installer/codex-config-migration';
import { requestUserInputFragment } from '../../src/cli/installer/targets/codex';
import { applyAntigravitySeatAgentRetirement, planAntigravitySeatAgentRetirement } from '../../src/cli/installer/targets/antigravity';
import { tomlFragment } from '../../src/core/host-config/toml-fragment';
import { antigravityMcpConfigHostPath, antigravityMcpConfigPath, openHostConfigGate, rollbackHostConfigTransaction } from '../../src/effects/host-config/gate';
import { hostConfigPathsAt } from '../../src/effects/host-config/store';
import { observeEntryIdentity } from '../../src/effects/host-config/whole-path';
import { openRepositoryGate, repositoryConfigPaths } from '../../src/effects/host-config/repository';
import { buildManagedHooks } from '../../src/cli/installer/managed-entries';
import { applyGlobalContextRefresh, preflightGlobalContextRefresh, renderGlobalRulesBlock } from '../../src/cli/installer/global-context';
const CLI = join(import.meta.dir, '../../src/cli/index.ts');
beforeAll(() => { seedGlobalPackageFixture(); });
function fixture(run: (home: string, env: NodeJS.ProcessEnv) => void) {
 const home = mkdtempSync(join(tmpdir(), 'user-uninstall-'));
 // Git config and the user excludes file resolve from the temporary HOME only.
 const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1' }; delete env.XDG_STATE_HOME; delete env.XDG_CONFIG_HOME; delete env.GIT_CONFIG_GLOBAL;
 try { run(home, env); } finally { rmSync(home, { recursive: true, force: true }); }
}
function put(home: string, path: string, content: string) { const absolute = join(home, path); mkdirSync(join(absolute, '..'), {recursive:true}); writeFileSync(absolute,content); }
/** rh's own write of the Codex input-mode key, through the host-config gate. */
function rhWritesInputMode(env: NodeJS.ProcessEnv, path: string) {
 openHostConfigGate({env}).apply([{path,fragments:[requestUserInputFragment(existsSync(path)?readFileSync(path,'utf8'):'')!]}]);
}
function ledger(home: string) { return JSON.parse(readFileSync(join(home,'.repo-harness/config/ledger.json'),'utf8')); }
function tree(home: string): string { return readdirSync(home, {recursive:true}).sort().map(String).map(p => {try{return `${p}:${readFileSync(join(home,p),'utf8')}`;}catch{return p;}}).join('\n'); }
test('restores original config, preserves siblings and archives, dry run is byte-identical', () => fixture((home, env) => {
 // An earlier rh version recorded its Codex change in the receipt; the first uninstall migrates it to the ledger.
 put(home,'.codex/config.toml','default_mode_request_user_input = true\nmodel = "user"\n');
 put(home,'.repo-harness/configuration-restore.json',JSON.stringify({protocol:1,changes:[{path:join(home,'.codex/config.toml'),selector:'default_mode_request_user_input',before:'default_mode_request_user_input = false\n',installed:'default_mode_request_user_input = true\n',active:true}]}));
 put(home,'.claude/settings.json',JSON.stringify({theme:'dark',hooks:{...buildManagedHooks('claude'),UserPromptSubmit:[{hooks:[{type:'command',command:'user-hook'}]}]}}));
 put(home,'.repo-harness/config.json',JSON.stringify({refactor_recommendations:{enabled:true},architecture:{projection_provider:'archctx',projection_apply:'manual'},custom:42}));
 put(home,'vault/archive.md','keep'); put(home,'.repo-harness/history/log','keep');
 const before=tree(home);
 const preview=runUserUninstall({target:'both',dryRun:true,env});
 expect(preview.status).toBe('complete'); expect(tree(home)).toBe(before);
 const result=runUserUninstall({target:'both',env}); expect(result.status).toBe('complete');
 expect(readFileSync(join(home,'.codex/config.toml'),'utf8')).toBe('default_mode_request_user_input = false\nmodel = "user"\n');
 expect(JSON.parse(readFileSync(join(home,'.claude/settings.json'),'utf8')).hooks.UserPromptSubmit[0].hooks[0].command).toBe('user-hook');
 expect(JSON.parse(readFileSync(join(home,'.repo-harness/config.json'),'utf8'))).toEqual({custom:42});
 expect(readFileSync(join(home,'vault/archive.md'),'utf8')).toBe('keep');
 expect(runUserUninstall({target:'both',env}).status).toBe('complete');
 expect({receipt:existsSync(configurationReceiptPath(home)),files:ledger(home).files}).toEqual({receipt:false,files:{}});
}));
test('an interrupted change in the receipt fails closed with its recovery step only for the target that owns its file', () => {
 // A pending entry of the other host stays in the receipt, byte for byte, and does not block this target.
 const rows=[{pending:['codex'],target:'both',status:'partial'},{pending:['codex'],target:'claude',status:'complete'},{pending:['claude'],target:'codex',status:'complete'},{pending:['codex','claude'],target:'claude',status:'partial'}] as const;
 for(const row of rows) fixture((home,env)=>{
  const name=JSON.stringify(row);
  const paths={codex:join(home,'.codex/config.toml'),claude:join(home,'.claude/settings.json')};
  const selectors={codex:'default_mode_request_user_input',claude:'allowedTools.codegraph'};
  put(home,'.codex/config.toml','default_mode_request_user_input = true\n');
  put(home,'.repo-harness/configuration-restore.json',JSON.stringify({protocol:1,changes:[],pending:{id:'x',before:row.pending.map((host)=>({path:paths[host],selector:selectors[host],value:null}))}}));
  const before=tree(home);const receipt=readFileSync(configurationReceiptPath(home),'utf8');const result=runUserUninstall({target:row.target,env});
  expect(result.status,name).toBe(row.status);
  expect(result.lines.join('\n').includes('from its value in the "pending" block'),name).toBe(row.status==='partial');
  if(row.status==='partial') expect(tree(home),name).toBe(before); else expect(readFileSync(configurationReceiptPath(home),'utf8'),name).toBe(receipt);
 });
});
test('user edits are preserved and return partial, with the ledger record retained', () => fixture((home,env)=>{
 rhWritesInputMode(env,join(home,'.codex/config.toml'));
 put(home,'.codex/config.toml','default_mode_request_user_input = false\n');
 const result=runUserUninstall({target:'both',env});expect(result.status).toBe('partial');
 expect(readFileSync(join(home,'.codex/config.toml'),'utf8')).toContain('false');expect(Object.keys(ledger(home).files)).toHaveLength(1);
}));
test('fresh adapter-only uninstall is idempotent',()=>fixture((home,env)=>{
 rhWritesInputMode(env,join(home,'.codex/config.toml'));
 put(home,'.codex/hooks.json',JSON.stringify({hooks:buildManagedHooks('codex')}));
 expect(runUserUninstall({target:'both',env}).exitCode).toBe(0);
 // The migration does not prove that rh created the file or its event arrays, so they stay, empty.
 expect(Object.values(JSON.parse(readFileSync(join(home,'.codex/hooks.json'),'utf8')).hooks).flat()).toEqual([]);
 const after=tree(home);expect(runUserUninstall({target:'both',env}).exitCode).toBe(0);expect(tree(home)).toBe(after);
}));
test('target codex retains Claude and shared profile configuration',()=>fixture((home,env)=>{
 rhWritesInputMode(env,join(home,'.codex/config.toml'));
 put(home,'.claude/settings.json',JSON.stringify({hooks:buildManagedHooks('claude')}));
 put(home,'.repo-harness/config.json','{"security":{"mode":"strict"}}');
 const claude=readFileSync(join(home,'.claude/settings.json'),'utf8');
 expect(runUserUninstall({target:'codex',env}).exitCode).toBe(0);
 expect(readFileSync(join(home,'.claude/settings.json'),'utf8')).toBe(claude);expect(existsSync(join(home,'.repo-harness/config.json'))).toBe(true);
}));
const TRUST_NOTE='Codex keeps its hook trust entries in [hooks.state]; rh does not remove them.';
test('unrecorded TOML stays untouched beside a hook trust note',()=>fixture((home,env)=>{
 const raw='default_mode_request_user_input = true\n[hooks.state]\nopaque = true\n';put(home,'.codex/config.toml',raw);
 const result=runUserUninstall({target:'both',env});expect(result.exitCode).toBe(0);expect(readFileSync(join(home,'.codex/config.toml'),'utf8')).toBe(raw);expect(result.lines).toContain(`[note] ${join(home,'.codex/config.toml')}: ${TRUST_NOTE}`);
}));
test('hook trust entries alone are a note: uninstall completes and retires install state',()=>fixture((home,env)=>{
 put(home,'.codex/config.toml','[hooks.state."hooks.json:pre_tool_use:0:0"]\ntrusted_hash = "sha256:a"\n');
 profile(home,[]);
 const result=runUserUninstall({target:'both',env});
 expect(result.exitCode,result.lines.join('\n')).toBe(0);expect(result.lines.at(-1)).toBe('[uninstall] complete');
 expect(result.lines.filter((line)=>line.startsWith('[note]'))).toEqual([`[note] ${join(home,'.codex/config.toml')}: ${TRUST_NOTE}`]);
 expect(existsSync(join(home,'.repo-harness/install-state.json'))).toBe(false);
}));
test('CLI dry-run JSON creates no lock, receipt or directories',()=>fixture((home,env)=>{
 const before=tree(home);const result=spawnSync('bun',[CLI,'uninstall','--dry-run','--json'],{env:{...env,BUN_RUNTIME_TRANSPILER_CACHE_PATH:'0'},encoding:'utf8'});
 expect(result.status).toBe(0);expect(JSON.parse(result.stdout).dryRun).toBe(true);expect(tree(home)).toBe(before);
}));
test('CLI --with-tools with one target is refused before any read or write',()=>fixture((home,env)=>{
 const before=tree(home);const result=spawnSync('bun',[CLI,'uninstall','--target','codex','--with-tools'],{env:{...env,BUN_RUNTIME_TRANSPILER_CACHE_PATH:'0'},encoding:'utf8'});
 expect([result.status,result.stderr.trim(),tree(home)]).toEqual([2,'rh uninstall: --with-tools needs --target both; the shared tools serve both hosts',before]);
}));
// JSON.parse quotes an identifier only up to a dash, so the JSON rows use an identifier-shaped fake token.
const BROKEN_TOML='k = sk-FAKE-SECRET-12345\n',BROKEN_JSON='{"k": sk_FAKE_SECRET_12345}';
test.each<[string,(home:string,env:NodeJS.ProcessEnv)=>void]>([
 ['config.toml with a ledger record',(home,env)=>{rhWritesInputMode(env,join(home,'.codex/config.toml'));put(home,'.codex/config.toml',BROKEN_TOML);}],
 ['config.toml with a receipt entry',(home)=>{put(home,'.codex/config.toml',BROKEN_TOML);put(home,'.repo-harness/configuration-restore.json',JSON.stringify({protocol:1,changes:[{path:join(home,'.codex/config.toml'),selector:'default_mode_request_user_input',before:null,installed:'default_mode_request_user_input = true\n',active:true}]}));}],
 ['install state',(home)=>put(home,'.repo-harness/install-state.json',BROKEN_JSON)],
 ['receipt',(home)=>put(home,'.repo-harness/configuration-restore.json',BROKEN_JSON)],
 ['rh config',(home)=>put(home,'.repo-harness/config.json',BROKEN_JSON)],
 ['repository excludes ledger',(home)=>put(home,'.repo-harness/repository-excludes.json',BROKEN_JSON)],
])('no parser message of a broken %s reaches rh uninstall output, text or --json (I1, #3164)',(name,seed)=>fixture((home,env)=>{
 seed(home,env);
 const bunInstall=mkdtempSync(join(tmpdir(),'user-uninstall-bun-'));
 try{
  for(const args of [['uninstall','--json'],['uninstall']]){
   const result=spawnSync('bun',[CLI,...args],{env:{...env,BUN_INSTALL:bunInstall,BUN_RUNTIME_TRANSPILER_CACHE_PATH:'0'},encoding:'utf8'});
   expect(result.status,`${name}: ${args.join(' ')}`).toBe(1);
   expect(result.stdout+result.stderr,`${name}: ${args.join(' ')}`).not.toMatch(/sk[-_]FAKE/);
   if(args.includes('--json')) expect(JSON.parse(result.stdout).items.some((item:{action:string})=>item.action==='unresolved'),name).toBe(true);
  }
 }finally{rmSync(bunInstall,{recursive:true,force:true});}
}),60_000);
test('malformed receipt prevents all mutation',()=>fixture((home,env)=>{
 put(home,'.repo-harness/configuration-restore.json','{"protocol":999}');
 put(home,'.codex/hooks.json',JSON.stringify({hooks:buildManagedHooks('codex')}));
 const before=tree(home);expect(runUserUninstall({target:'both',env}).exitCode).toBe(1);expect(tree(home)).toBe(before);
}));
test('a symlinked host root is followed: rh entries go from the linked hook file, and the link stays',()=>fixture((home,env)=>{
 put(home,'outside/hooks.json',JSON.stringify({hooks:buildManagedHooks('codex')}));symlinkSync(join(home,'outside'),join(home,'.codex'));
 expect(runUserUninstall({target:'both',env}).exitCode).toBe(0);expect(Object.values(JSON.parse(readFileSync(join(home,'outside/hooks.json'),'utf8')).hooks).flat()).toEqual([]);expect(lstatSync(join(home,'.codex')).isSymbolicLink()).toBe(true);
}));

test('active legacy CodeGraph receipts never block other-host uninstall or prevent removing other managed surfaces, while inactive CodeGraph receipts complete cleanly',()=>fixture((home,env)=>{
 const claudePath=join(home,'.claude.json');
 const codexPath=join(home,'.codex/config.toml');
 const codexHooks=join(home,'.codex/hooks.json');
 const claudeContent=JSON.stringify({mcpServers:{codegraph:{command:'new'},user:{command:'keep'}},allowedTools:['user-tool','mcp__codegraph__*']});
 const codexContent='model = "user"\n[mcp_servers.codegraph]\ncommand = "cg"\n';
 put(home,'.claude.json',claudeContent);
 put(home,'.codex/config.toml',codexContent);
 put(home,'.codex/hooks.json',JSON.stringify({hooks:buildManagedHooks('codex')}));
 // Only a Codex active receipt exists: targeted Claude uninstall completes cleanly without touching Codex.
 put(home,'.repo-harness/configuration-restore.json',JSON.stringify({protocol:1,changes:[
  {path:codexPath,selector:'mcp_servers.codegraph',before:null,installed:'[mcp_servers.codegraph]\ncommand = "cg"\n',active:true},
 ]}));
 expect(runUserUninstall({target:'claude',env,dryRun:true}).status).toBe('complete');
 expect(runUserUninstall({target:'claude',env}).status).toBe('complete');
 expect(readFileSync(codexPath,'utf8')).toBe(codexContent);

 // Codex uninstall keeps the active legacy CodeGraph receipt untouched as unresolved, but still removes managed hooks.
 const codexPreview=runUserUninstall({target:'codex',env,dryRun:true});
 expect(codexPreview.status).toBe('partial');
 expect(codexPreview.lines.join('\n')).toContain('bun add -g repo-harness@0.40.2 --no-cache');
 const codexApply=runUserUninstall({target:'codex',env});
 expect(codexApply.status).toBe('partial');
 expect(codexApply.lines.join('\n')).toContain('bun add -g repo-harness@0.40.2 --no-cache');
 expect(Object.values(JSON.parse(readFileSync(codexHooks,'utf8')).hooks).flat()).toEqual([]);
 expect(readFileSync(codexPath,'utf8')).toBe(codexContent);

 // Inactive CodeGraph receipts from earlier uninstalls do not block uninstall.
 put(home,'.repo-harness/configuration-restore.json',JSON.stringify({protocol:1,changes:[
  {path:claudePath,selector:'mcpServers.codegraph',before:null,installed:JSON.stringify({command:'new'}),active:false},
  {path:claudePath,selector:'allowedTools.codegraph',before:null,installed:JSON.stringify('mcp__codegraph__*'),active:false},
  {path:codexPath,selector:'mcp_servers.codegraph',before:null,installed:'[mcp_servers.codegraph]\ncommand = "cg"\n',active:false},
 ]}));
 expect(runUserUninstall({target:'both',env,dryRun:true}).status).toBe('complete');
 expect(runUserUninstall({target:'both',env}).status).toBe('complete');
 expect(readFileSync(claudePath,'utf8')).toBe(claudeContent);
 expect(readFileSync(codexPath,'utf8')).toBe(codexContent);
}));

/** A protocol 5 state and a `created` core record of each path, as an install leaves them. */
function profile(home: string, entries: readonly { path: string; committed: PathCommitted; kind?: 'user_managed' }[]) {
 const env={HOME:home};
 put(home,relative(home,installStateFixturePath(env)),JSON.stringify({protocol:5,...versions(['architecture']),selection:['architecture'],transaction_id:'fixture',applied_at:new Date().toISOString(),previous:null}));
 seedPathRecords(env,Object.fromEntries(entries.map(({path,committed,kind})=>[pathRecordKey(env,path),{owner:'core',host:pathRecordHost(env,path)!,kind:kind??'created' as const,baseline:{state:'unknown' as const},committed}])));
}
function ownedFile(path: string, content: string) { return {path,committed:{type:'file' as const,sha256:`sha256:${createHash('sha256').update(content).digest('hex')}`}}; }
function ownedLink(path: string, target: string) { return {path,committed:{type:'symlink' as const,target}}; }
/** A protocol 3 state with a manifest section record: the uninstall entry migrates it once. */
function legacyProfile(home: string, path: string, content: string) {
 const entry={owner:'architecture',authority:'repo-harness-install-transaction',removal:'managed-surfaces-only',path,type:'managed-file',content_hash:`sha256:${createHash('sha256').update(content).digest('hex')}`,managed_marker:'codegraph-config-projection',symlink_target:null};
 put(home,relative(home,installStateFixturePath({HOME:home})),JSON.stringify({protocol:3,...versions(['architecture']),selection:['architecture'],transaction_id:'fixture',applied_at:new Date().toISOString(),ownership_manifest:[entry],previous:null}));
}
test('removes profile-owned rules, restores a file that rh replaced, and retires profile but preserves user files',()=>fixture((home,env)=>{
 const path=join(home,'.codex/rules/anti-patterns.md');put(home,'.codex/rules/anti-patterns.md','owned');put(home,'.codex/rules/user.md','user');
 profile(home,[ownedFile(path,'owned')]);
 const agent=join(home,'.claude/agents/explorer.md');put(home,'.claude/agents/explorer.md','mine');
 // P1: a replaced file that the user deleted loses its record at the uninstall read, and the uninstall writes nothing there.
 const deleted=join(home,'.claude/agents/deleted.md');put(home,'.claude/agents/deleted.md','theirs');
 openHostConfigGate({env}).writePaths([agent,deleted].map((file)=>({path:file,owner:'core',entry:{type:'file' as const,bytes:Buffer.from('rh')},replace:true})));
 rmSync(deleted);
 // A repository record (#2854) is not the uninstall's: it stays without --with-repositories (D8).
 const worktree=join(home,'repo'),repoFile=join(worktree,'.claude/settings.json');put(home,'repo/.claude/settings.json','user\n');
 const repository={repositoryId:join(worktree,'.git'),worktree};
 openRepositoryGate(env,repository).writePaths([{path:repoFile,owner:'core',replace:true,entry:{type:'file',bytes:Buffer.from('stripped\n')}}]);
 const repoLedger=readFileSync(repositoryConfigPaths(env,repository).ledger);
 const result=runUserUninstall({target:'both',env});
 expect(result.status).toBe('complete');expect(existsSync(path)).toBe(false);
 expect({action:result.items.find((item)=>item.path===agent)?.action,agent:readFileSync(agent,'utf8'),paths:ledger(home).paths}).toEqual({action:'restored',agent:'mine',paths:{}});
 expect([existsSync(deleted),readFileSync(repoFile,'utf8'),readFileSync(repositoryConfigPaths(env,repository).ledger).equals(repoLedger)]).toEqual([false,'stripped\n',true]);
 // The vault copy of the replaced file is retired for a later rh config gc.
 expect(ledger(home).retired.map((entry: {sha256: string})=>entry.sha256)).toContain(`sha256:${createHash('sha256').update('mine').digest('hex')}`);
 expect(readFileSync(join(home,'.codex/rules/user.md'),'utf8')).toBe('user');expect(existsSync(join(home,'.repo-harness/install-state.json'))).toBe(false);
}));
test('uninstall names the repositories that still hold rh files, and --with-repositories takes out only what rh wrote',()=>fixture((home,env)=>{
 const worktree=join(realpathSync(home),'repo');mkdirSync(worktree);
 const git=(...args: string[])=>spawnSync('git',args,{cwd:worktree,env,encoding:'utf8'}).stdout;
 git('init','-q');put(worktree,'.ai/harness/policy.json','{ "mine": 1 }\n');put(worktree,'.gitignore','dist/\n');put(worktree,'CLAUDE.md','my own guide\n');
 // A removed worktree of another clone, below this repository: its record must not select this repository.
 const other={repositoryId:join(worktree,'gone/.git'),worktree:join(worktree,'gone')};mkdirSync(other.worktree);
 openRepositoryGate(env,other).writePaths([{path:join(other.worktree,'x.md'),owner:'core',entry:{type:'file',bytes:Buffer.from('rh')}}]);rmSync(other.worktree,{recursive:true});
 // A repository where a file replaced the recorded directory, and one that Git cannot read: each is its own line.
 const changed=join(realpathSync(home),'a-changed'),broken=join(realpathSync(home),'a-broken');
 for(const root of [changed,broken]){mkdirSync(root);spawnSync('git',['init','-q'],{cwd:root,env});openRepositoryGate(env,{repositoryId:join(root,'.git'),worktree:root}).writePaths(['docs/a.md','b.md'].map((path)=>({path:join(root,path),owner:'core',entry:{type:'file' as const,bytes:Buffer.from('rh')}})));}
 rmSync(join(changed,'docs'),{recursive:true});writeFileSync(join(changed,'docs'),'mine');rmSync(join(broken,'.git'),{recursive:true});writeFileSync(join(broken,'.git'),'not a git file');
 const file=(path: string,replace=false)=>({path:join(worktree,path),owner:'core',replace,entry:{type:'file' as const,bytes:Buffer.from('rh\n')}});
 openRepositoryGate(env,{repositoryId:join(worktree,'.git'),worktree}).writePaths([file('.ai/harness/policy.json',true),file('docs/a/spec.md'),
  {...file('.gitignore',true),entry:{type:'file',bytes:Buffer.from('dist/\n# BEGIN rh\n.repo-harness/\n# END rh\n')}},
  ...['AGENTS.md','GEMINI.md','tasks/lessons.md'].map((path)=>({...file(path),entry:{type:'file' as const,bytes:Buffer.from('# Rules\n\n- rh rule\n- rh rule 2\n')}}))]);
 // The user adds facts around the text of rh, changes a line of rh, and writes a lesson. CLAUDE.md was there before rh.
 const mixed={'.gitignore':'out/\ndist/\n# BEGIN rh\n.repo-harness/\n# END rh\nlogs/\n','AGENTS.md':'# Rules\n\n- rh rule\n- The API uses port 8080.\n- rh rule 2\n\n## Facts\n','GEMINI.md':'# Rules\n\n- rh rule, changed\n- rh rule 2\n','tasks/lessons.md':'# Rules\n\n- rh rule\n- rh rule 2\n- a lesson\n'};
 for(const [path,text] of Object.entries(mixed))writeFileSync(join(worktree,path),text);
 const named=runUserUninstall({target:'both',env});
 expect({status:named.status,items:named.items.filter((item)=>[worktree,changed,broken].includes(item.path)).map((item)=>[item.path,item.action,item.reason.includes('--with-repositories')]).sort(),codex:runUserUninstall({target:'codex',env}).items.some((item)=>item.path===worktree)})
  .toEqual({status:'complete',items:[[broken,'kept',false],[changed,'kept',false],[worktree,'kept',true]],codex:false});
 const before=tree(worktree);
 expect(runUserUninstall({target:'both',withRepositories:true,dryRun:true,env}).status).toBe('partial');expect(tree(worktree)).toBe(before);
 const result=runUserUninstall({target:'both',withRepositories:true,env});
 expect(Object.fromEntries(result.items.filter((item)=>item.path.startsWith(worktree)).map((item)=>[relative(worktree,item.path),item.action])))
  .toEqual({'.ai/harness/policy.json':'reverted','docs/a/spec.md':'reverted','.gitignore':'reverted','AGENTS.md':'reverted','GEMINI.md':'unresolved','tasks/lessons.md':'unresolved'});
 expect(Object.fromEntries(['CLAUDE.md',...Object.keys(mixed)].map((path)=>[path,readFileSync(join(worktree,path),'utf8')])))
  .toEqual({...mixed,'CLAUDE.md':'my own guide\n','.gitignore':'out/\ndist/\nlogs/\n','AGENTS.md':'- The API uses port 8080.\n\n## Facts\n'});
 expect([result.items.find((item)=>item.path===broken)?.action,readFileSync(join(changed,'docs'),'utf8')]).toEqual(['unresolved','mine']);
 expect(readdirSync(worktree,{recursive:true}).map(String).filter((path)=>!/^\.git(\/|$)/.test(path)).sort()).toEqual(['.ai','.ai/harness','.ai/harness/backups','.ai/harness/backups/.gitignore','.ai/harness/backups/staging','.ai/harness/policy.json','.gitignore','AGENTS.md','CLAUDE.md','GEMINI.md','tasks','tasks/lessons.md']);
 expect(readFileSync(join(worktree,'.ai/harness/policy.json'),'utf8')).toBe('{ "mine": 1 }\n');
}));
test('a repository restore keeps the bytes and the order of user text, and leaves a reused worktree path alone',()=>fixture((home,env)=>{
 const root=join(realpathSync(home),'repo'),parent=join(realpathSync(home),'parent');
 for(const path of [root,join(parent,'wt')])mkdirSync(path,{recursive:true});
 for(const cwd of [root,parent])spawnSync('git',['init','-q'],{cwd,env});
 const rules='# Rules\n\n- a\n\n- b\n',gate=openRepositoryGate(env,{repositoryId:join(root,'.git'),worktree:root});
 const write=(path: string)=>({path:join(root,path),owner:'core',entry:{type:'file' as const,bytes:Buffer.from(rules)}});
 gate.writePaths(['AGENTS.md','CLAUDE.md','GEMINI.md'].map(write));
 // A worktree of the clone `parent` is gone, and the user made a directory with their own file at its path.
 const reused=join(parent,'wt/AGENTS.md');openRepositoryGate(env,{repositoryId:join(parent,'.git'),worktree:parent}).writePaths([{...write('x'),path:reused}]);writeFileSync(reused,`${rules}my notes\n`);
 const latin1=Buffer.concat([Buffer.from(rules),Buffer.from([0x43,0x61,0x66,0xe9,0x0a])]);writeFileSync(join(root,'AGENTS.md'),latin1);
 // Two equal lines: rh cannot know which empty line is the user's.
 const twoFits='# Rules\n\n- a\n\n- mine\n\n- b\n';writeFileSync(join(root,'CLAUDE.md'),twoFits);
 const result=runUserUninstall({target:'both',withRepositories:true,env});
 expect(result.items.filter((item)=>!item.path.includes('.repo-harness')).map((item)=>[relative(home,item.path).replace(/^.*\/(?=repo|parent)/,''),item.action]).sort())
  .toEqual([['parent/wt/AGENTS.md','kept'],['repo/AGENTS.md','reverted'],['repo/CLAUDE.md','unresolved'],['repo/GEMINI.md','reverted']]);
 expect(readFileSync(join(root,'AGENTS.md'))).toEqual(latin1.subarray(Buffer.byteLength(rules)));expect(readFileSync(join(root,'CLAUDE.md'),'utf8')).toBe(twoFits);
 expect(readFileSync(reused,'utf8')).toBe(`${rules}my notes\n`);
}));
test('modified profile-owned rule remains retryable with ownership retained',()=>fixture((home,env)=>{
 const path=join(home,'.codex/rules/anti-patterns.md');put(home,'.codex/rules/anti-patterns.md','user-edited');profile(home,[ownedFile(path,'owned')]);
 expect(runUserUninstall({target:'both',env}).status).toBe('partial');expect(readFileSync(path,'utf8')).toBe('user-edited');expect(existsSync(join(home,'.repo-harness/install-state.json'))).toBe(true);
 expect(Object.keys(ledger(home).paths)).toEqual([pathRecordKey({HOME:home},path)]);
 const agent=join(home,'.claude/agents/explorer.md');put(home,'.claude/agents/explorer.md','fleet copy');
 openHostConfigGate({env}).adoptReplacedPath(agent,'core',Buffer.from('old user file'));
 const copy=join(home,'.repo-harness/config/vault',createHash('sha256').update('old user file').digest('hex'));
 for (const dryRun of [true,false]) {
  const result=runUserUninstall({target:'both',env,dryRun});
  expect(result.status).toBe('partial');
  expect(result.lines).toContain(`[unresolved] ${agent}: rh recorded no identity for it, so nothing proves that rh wrote it; preserved; the file before rh is in ${copy}`);
 }
 expect(readFileSync(agent,'utf8')).toBe('fleet copy');expect(readFileSync(copy,'utf8')).toBe('old user file');
}));
test('owned symlink removal never follows the skill source',()=>fixture((home,env)=>{
 put(home,'source/SKILL.md','keep');mkdirSync(join(home,'.codex/skills'),{recursive:true});const path=join(home,'.codex/skills/check');symlinkSync(join(home,'source'),path);
 profile(home,[ownedLink(path,join(home,'source'))]);
 expect(runUserUninstall({target:'both',env}).status).toBe('complete');expect(existsSync(path)).toBe(false);expect(readFileSync(join(home,'source/SKILL.md'),'utf8')).toBe('keep');
}));
test('a codex uninstall keeps every claude record under a linked ~/.claude, and no uninstall removes a user-managed file',()=>fixture((home,env)=>{
 const dotfiles=join(home,'dotfiles/claude');mkdirSync(join(dotfiles,'skills'),{recursive:true});symlinkSync(dotfiles,join(home,'.claude'));
 put(home,'source/SKILL.md','keep');const link=join(home,'.claude/skills/check');symlinkSync(join(home,'source'),link);
 const rule=join(home,'.codex/rules/anti-patterns.md');put(home,'.codex/rules/anti-patterns.md','owned');
 const kept=join(home,'.codex/agents/explorer.toml');put(home,'.codex/agents/explorer.toml','mine');
 profile(home,[ownedLink(link,join(home,'source')),ownedFile(rule,'owned'),{...ownedFile(kept,'mine'),kind:'user_managed'}]);
 const key=(path: string)=>pathRecordKey({HOME:home},path);
 expect(runUserUninstall({target:'codex',env}).status).toBe('complete');
 expect([existsSync(rule),lstatSync(link).isSymbolicLink(),readFileSync(kept,'utf8')]).toEqual([false,true,'mine']);
 expect(Object.keys(ledger(home).paths).sort()).toEqual([key(link),key(kept)].sort());
 expect(runUserUninstall({target:'both',env}).status).toBe('complete');
 expect([existsSync(link),readFileSync(kept,'utf8'),ledger(home).paths]).toEqual([false,'mine',{}]);
}));
test('a recorded skill under a ~/.claude linked outside HOME is checked beneath that root and goes',()=>fixture((home,env)=>{
 const outside=mkdtempSync(join(tmpdir(),'claude-dotfiles-'));
 try {
  mkdirSync(join(outside,'skills'),{recursive:true});symlinkSync(outside,join(home,'.claude'));
  put(home,'source/SKILL.md','keep');const link=join(home,'.claude/skills/check');symlinkSync(join(home,'source'),link);
  profile(home,[ownedLink(link,join(home,'source'))]);
  const result=runUserUninstall({target:'both',env});
  expect(result.status,result.lines.join('\n')).toBe('complete');expect([existsSync(link),ledger(home).paths]).toEqual([false,{}]);
 } finally { rmSync(outside,{recursive:true,force:true}); }
}));
test('an uninstall keeps a personal file and a foreign skill that a path record names outside every install surface',()=>fixture((home,env)=>{
 const personal=join(home,'.codex/rules/personal.md');const foreign=join(home,'.claude/skills/foreign-skill');
 put(home,'.codex/rules/personal.md','mine');put(home,'.claude/skills/foreign-skill/SKILL.md','mine');
 profile(home,[ownedFile(personal,'mine'),{path:foreign,committed:{type:'directory' as const,sha256:hashManagedTree(foreign)}}]);
 expect(runUserUninstall({target:'both',env}).status).toBe('complete');
 expect([readFileSync(personal,'utf8'),readFileSync(join(foreign,'SKILL.md'),'utf8')]).toEqual(['mine','mine']);
}));
// A protocol 4 state comes after the move that gave the ledger its path records, so it has no protocol 1 ledger.
test.each([[3,1],[3,2],[4,2]])('a protocol %i install state with a protocol %i ledger: the dry run writes nothing and reports what the uninstall does',(stateProtocol,ledgerProtocol)=>fixture((home,env)=>{
 const rule=join(home,'.codex/agents/explorer.toml');put(home,'.codex/agents/explorer.toml','owned');
 rhWritesInputMode(env,join(home,'.codex/config.toml'));
 const lockPath=join(home,'.agents/.skill-lock.json');
 if(stateProtocol===3) recordLegacyInstallOwnership([rule],env);
 else {
  // A protocol 4 staged skill whose Skills CLI lock stanza matches, as a lock restored from a backup does (GK-3222-3).
  put(home,'source/SKILL.md','keep');mkdirSync(join(home,'.agents/skills'),{recursive:true});const staged=join(home,'.agents/skills/think');symlinkSync(join(home,'source'),staged);
  put(home,'.agents/.skill-lock.json',`${JSON.stringify({version:3,skills:{think:{source:'tw93/Waza'},'user-skill':{source:'user/repo'}}},null,2)}\n`);
  profile(home,[ownedFile(rule,'owned'),ownedLink(staged,join(home,'source'))]);
  const state=installStateFixturePath(env);writeFileSync(state,JSON.stringify({...JSON.parse(readFileSync(state,'utf8')),protocol:4,pi_packages:[]}));
 }
 // The ledger as an earlier rh version left it.
 const {paths,retired:_retired,recovery:_recovery,tools:_tools,...text}=ledger(home);
 writeFileSync(join(home,'.repo-harness/config/ledger.json'),JSON.stringify(ledgerProtocol===1?{...text,protocol:1}:{...text,protocol:2,paths}));
 const before=tree(home);
 const dryRun=runUserUninstall({target:'both',dryRun:true,env});
 expect(dryRun.lines).toContain(`[reverted] ${pathRecordKey(env,rule)}: unchanged transaction-owned surface`);
 expect(tree(home)).toBe(before);
 const result=runUserUninstall({target:'both',env});
 expect({exitCode:dryRun.exitCode,items:dryRun.items}).toEqual({exitCode:result.exitCode,items:result.items});
 expect(result.exitCode,result.lines.join('\n')).toBe(0);
 // The protocol 4 state proves no stanza bytes: the move claims no lock stanza, and the uninstall leaves the lock as it was.
 if(stateProtocol===4) expect([dryRun.items.some((item)=>item.path===lockPath),openHostConfigGate({env}).recorded(lockPath),JSON.parse(readFileSync(lockPath,'utf8')).skills])
  .toEqual([false,[],{think:{source:'tw93/Waza'},'user-skill':{source:'user/repo'}}]);
}));
const lockSkills=(lockPath:string)=>JSON.parse(readFileSync(lockPath,'utf8')).skills;
test.each(['gone','edited'] as const)('ownership probes P1 and P2: a lock stanza that the Skills CLI wrote through the gate and that is %s now is never taken out by uninstall',(shape)=>fixture((home,env)=>{
 put(home,'source/SKILL.md','keep');mkdirSync(join(home,'.agents/skills'),{recursive:true});const staged=join(home,'.agents/skills/think');symlinkSync(join(home,'source'),staged);
 profile(home,[ownedLink(staged,join(home,'source'))]);
 const lockPath=join(home,'.agents/.skill-lock.json');put(home,'.agents/.skill-lock.json',`${JSON.stringify({version:3,skills:{'user-skill':{source:'user/repo'}}},null,2)}\n`);
 recordLockEntry(lockPath,env);
 const skills=lockSkills(lockPath);
 const now=shape==='gone'?{'user-skill':skills['user-skill']}:{...skills,think:{source:'tw93/Waza',pinned:true}};
 writeFileSync(lockPath,`${JSON.stringify({version:3,skills:now},null,2)}\n`);
 const first=runUserUninstall({target:'both',env});
 expect([lockSkills(lockPath),openHostConfigGate({env}).recorded(lockPath).length]).toEqual([now,shape==='gone'?0:1]);
 if(shape==='edited'){expect(first.exitCode).not.toBe(0);return;}
 // P1: the stanza that the user registers again after the record went stays through a later uninstall.
 expect(first.exitCode).toBe(0);
 const again={...now,think:{source:'tw93/Waza'}};
 writeFileSync(lockPath,`${JSON.stringify({version:3,skills:again},null,2)}\n`);
 expect(runUserUninstall({target:'both',env}).exitCode).toBe(0);
 expect(lockSkills(lockPath)).toEqual(again);
}));
/** The Skills CLI as the runtime runs it: a delegated writer that adds `think` to the lock. */
function recordLockEntry(lockPath:string,env:NodeJS.ProcessEnv){
 openHostConfigGate({env}).delegate([{path:lockPath,owner:'core',selectors:['skills.think']}],()=>{
  const data=JSON.parse(readFileSync(lockPath,'utf8'));writeFileSync(lockPath,`${JSON.stringify({...data,skills:{...data.skills,think:{source:'tw93/Waza'}}},null,2)}\n`);
 });
}
test('the provider lock under an XDG_STATE_HOME outside HOME loses only the entry that rh recorded; the HOME lock stays',()=>fixture((home,env)=>{
 const state=mkdtempSync(join(tmpdir(),'user-uninstall-state-'));const lockPath=join(state,'skills/.skill-lock.json');
 try {
  put(home,'source/SKILL.md','keep');mkdirSync(join(home,'.agents/skills'),{recursive:true});const path=join(home,'.agents/skills/think');symlinkSync(join(home,'source'),path);
  profile(home,[ownedLink(path,join(home,'source'))]);
  const before=`${JSON.stringify({version:3,skills:{'user-skill':{source:'user/repo'}}},null,2)}\n`;
  put(state,'skills/.skill-lock.json',before);put(home,'.agents/.skill-lock.json','{"skills":{"think":{}}}');
  const xdg={...env,XDG_STATE_HOME:state};
  recordLockEntry(lockPath,xdg);
  expect(runUserUninstall({target:'both',env:xdg}).status).toBe('complete');expect(existsSync(path)).toBe(false);
  expect(readFileSync(lockPath,'utf8')).toBe(before);
  expect(readFileSync(join(home,'.agents/.skill-lock.json'),'utf8')).toBe('{"skills":{"think":{}}}');
 } finally { rmSync(state,{recursive:true,force:true}); }
}));
test.skipIf(process.platform==='win32'||process.getuid?.()===0)('a failed provider lock write retires the lock record first and keeps its entry',()=>fixture((home,env)=>{
 const lockDir=join(home,'.local/state/skills');const lockPath=join(lockDir,'.skill-lock.json');const xdg={...env,XDG_STATE_HOME:join(home,'.local/state')};
 put(home,'source/SKILL.md','keep');mkdirSync(join(home,'.agents/skills'),{recursive:true});const path=join(home,'.agents/skills/think');symlinkSync(join(home,'source'),path);
 profile(home,[ownedLink(path,join(home,'source'))]);
 put(home,'.local/state/skills/.skill-lock.json',JSON.stringify({skills:{'user-skill':{}}}));recordLockEntry(lockPath,xdg);chmodSync(lockDir,0o500);
 const repo=join(realpathSync(home),'repo'),file=join(repo,'AGENTS.md');mkdirSync(repo);spawnSync('git',['init','-q'],{cwd:repo,env});
 openRepositoryGate(env,{repositoryId:join(repo,'.git'),worktree:repo}).writePaths([{path:file,owner:'core',entry:{type:'file',bytes:Buffer.from('rh')}}]);
 const failed=runUserUninstall({target:'both',withRepositories:true,env:xdg});
 // rh stopped before the repository, so its planned line must not say that the file went.
 expect([failed.status,existsSync(file),failed.items.filter((item)=>item.path===file).map((item)=>item.action)]).toEqual(['partial',true,['unresolved']]);
 const recorded=openHostConfigGate({env:xdg}).recorded(lockPath).map((record)=>record.selector);
 chmodSync(lockDir,0o700);
 // The claim went before the failed write (#3227): the entry stays with no claim, and a retry keeps it.
 expect(recorded).toEqual([]);
 expect(runUserUninstall({target:'both',env:xdg}).status).toBe('complete');
 expect(Object.keys(JSON.parse(readFileSync(lockPath,'utf8')).skills).sort()).toEqual(['think','user-skill']);
}));
const RULES_BLOCK=renderGlobalRulesBlock(join(import.meta.dir,'../..'),{preset:'en',instruction:'Use English to report to user.'}).trimEnd();
test('managed context block cleanup keeps user prose',()=>fixture((home,env)=>{
 put(home,'.codex/AGENTS.md',`user-before\n${RULES_BLOCK}\nuser-after\n`);
 expect(runUserUninstall({target:'codex',env}).status).toBe('complete');expect(readFileSync(join(home,'.codex/AGENTS.md'),'utf8')).toBe('user-before\nuser-after\n');
}));
test('rules blocks revert to the original bytes, keep a later user line and an edited block, and a shared link is one file',()=>fixture((home,env)=>{
 const root=join(import.meta.dir,'../..');const claude=join(home,'.claude/CLAUDE.md');const codex=join(home,'.codex/AGENTS.md');
 const install=()=>expect(applyGlobalContextRefresh(preflightGlobalContextRefresh(root,home,['codex','claude'],'en'),home).status).toBe('ok');
 put(home,'.claude/CLAUDE.md','claude notes');put(home,'.codex/AGENTS.md','codex notes\n');
 install();expect(readFileSync(claude,'utf8')).toBe(`claude notes\n\n${RULES_BLOCK}`);
 const refresh=preflightGlobalContextRefresh(root,home,['claude','codex'],undefined);
 expect(refresh.files.map(({state,outcome})=>[state,outcome])).toEqual([['managed-current','unchanged'],['managed-current','unchanged']]);
 expect(applyGlobalContextRefresh(refresh,home).status).toBe('ok');
 expect(runUserUninstall({target:'both',env}).status).toBe('complete');
 expect([readFileSync(claude,'utf8'),readFileSync(codex,'utf8')]).toEqual(['claude notes','codex notes\n']);
 expect(existsSync(join(home,'.repo-harness/global-context-backups'))).toBe(false);
 install();appendFileSync(codex,'later\n');writeFileSync(claude,readFileSync(claude,'utf8').replace('## Reporting','- My own rule.\n\n## Reporting'));
 const edited=readFileSync(claude,'utf8');const result=runUserUninstall({target:'both',env});
 expect(readFileSync(codex,'utf8')).toBe('codex notes\nlater\n');expect(readFileSync(claude,'utf8')).toBe(edited);
 expect(result.lines).toContain(`[unresolved] ${claude}: changed since rh wrote it; preserved: global-working-rules`);
 rmSync(claude);symlinkSync(codex,claude);install();
 expect(readFileSync(codex,'utf8').split(RULES_BLOCK)).toHaveLength(2);
 expect(runUserUninstall({target:'both',env}).status).toBe('complete');
 expect(readFileSync(codex,'utf8')).toBe('codex notes\nlater\n');expect(lstatSync(claude).isSymbolicLink()).toBe(true);
}));
test.each(['outside edit', 'edited block', 'absent', 'same bytes', 'restored'] as const)('Pi rules uninstall preserves user data after %s', (state) => fixture((home, env) => {
  const root = join(import.meta.dir, '../..');
  const path = join(home, '.pi', 'agent', 'AGENTS.md');
  const original = 'Personal rules\n';
  if (state !== 'same bytes') put(home, '.pi/agent/AGENTS.md', original);
  expect(applyGlobalContextRefresh(preflightGlobalContextRefresh(root, home, ['pi'], 'en'), home).status).toBe('ok');
  const installed = readFileSync(path, 'utf8');
  let expected: string | null = original;
  switch (state) {
    case 'outside edit':
      appendFileSync(path, 'Another personal rule\n');
      expected += 'Another personal rule\n';
      break;
    case 'edited block':
      expected = installed.replace('## Reporting', 'Personal edit\n\n## Reporting');
      writeFileSync(path, expected);
      break;
    case 'absent':
      rmSync(path);
      expected = null;
      break;
    case 'same bytes':
      renameSync(path, join(home, 'installed-copy.md'));
      writeFileSync(path, installed);
      expected = '';
      break;
    case 'restored':
      writeFileSync(path, original);
      break;
  }
  const inode = lstatSync(path, { throwIfNoEntry: false })?.ino;
  const result = runUserUninstall({ target: 'both', env });
  expect(result.status, result.lines.join('\n')).toBe(state === 'edited block' ? 'partial' : 'complete');
  expect(existsSync(path) ? readFileSync(path, 'utf8') : null).toBe(expected);
  if (state === 'restored' || state === 'edited block') expect(lstatSync(path).ino).toBe(inode!);
}));

test.each([true, false])('Pi rules uninstall removes only an empty created file that shadows a fallback (%s)', (withFallback) => fixture((home, env) => {
  const root = join(import.meta.dir, '../..');
  const path = join(home, '.pi', 'agent', 'AGENTS.md');
  const fallback = join(home, '.pi', 'agent', 'CLAUDE.md');
  expect(applyGlobalContextRefresh(preflightGlobalContextRefresh(root, home, ['pi'], 'en'), home).status).toBe('ok');
  if (withFallback) writeFileSync(fallback, 'Personal Pi rules.\n');
  const installed = readFileSync(path, 'utf8');
  const preview = runUserUninstall({ target: 'both', env, dryRun: true });
  expect(readFileSync(path, 'utf8')).toBe(installed);
  const result = runUserUninstall({ target: 'both', env });
  expect(result.status, result.lines.join('\n')).toBe('complete');
  expect(result.items.find(item => item.path === path)).toEqual(preview.items.find(item => item.path === path));
  if (withFallback) {
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(fallback, 'utf8')).toBe('Personal Pi rules.\n');
  } else expect(readFileSync(path, 'utf8')).toBe('');
}));

test.skipIf(process.platform === 'win32')('Pi rules uninstall refuses a replacement link to the installed bytes', () => fixture((home, env) => {
  const root = join(import.meta.dir, '../..');
  const path = join(home, '.pi', 'agent', 'AGENTS.md');
  const outside = join(home, 'dotfiles');
  expect(applyGlobalContextRefresh(preflightGlobalContextRefresh(root, home, ['pi'], 'en'), home).status).toBe('ok');
  mkdirSync(outside);
  const moved = join(outside, 'AGENTS.md');
  const installed = readFileSync(path, 'utf8');
  renameSync(path, moved);
  symlinkSync(moved, path);
  const result = runUserUninstall({ target: 'both', env });
  expect(result.items).toContainEqual(expect.objectContaining({ path, action: 'unresolved' }));
  expect(lstatSync(path).isSymbolicLink()).toBe(true);
  expect(readFileSync(moved, 'utf8')).toBe(installed);
}));

/** Every entry outside ~/.repo-harness and ~/.bun, with the bytes and mode of each file. */
function hostSnapshot(home: string) {
 return readdirSync(home,{recursive:true}).map(String).filter((p)=>!/^\.(repo-harness|bun)([\\/]|$)/.test(p)).sort().map((p)=>{
  const stat=lstatSync(join(home,p));return stat.isFile()?[p,stat.mode&0o777,readFileSync(join(home,p),'utf8')]:[p,stat.isDirectory()?'dir':'other'];
 });
}
test('install then uninstall leaves the six host text files byte-identical with their modes, and nothing new outside ~/.repo-harness',()=>withTempHome('host-config-roundtrip',(home)=>{
 const env={...process.env};const root=join(import.meta.dir,'../..');
 const seeds:Record<string,[string,number]>={'.codex/config.toml':['model = "user"\n',0o644],'.codex/hooks.json':['{\n  "hooks": {}\n}\n',0o644],
  '.claude/settings.json':['{\n  "theme": "dark"\n}\n',0o640],'.claude.json':['{\n  "user": 1\n}',0o644],'.claude/CLAUDE.md':['claude notes\n',0o644],'.codex/AGENTS.md':['codex notes',0o600]};
 for(const [path,[content,mode]] of Object.entries(seeds)){put(home,path,content);chmodSync(join(home,path),mode);}
 const before=hostSnapshot(home);
 expect(runInstall({target:'both',location:'global'}).exitCode).toBe(0);
 openHostConfigGate({env}).apply([{path:join(home,'.claude.json'),backup:CLAUDE_ROOT_CONFIG_BACKUP,fragments:[{owner:'architecture',selector:'mcpServers.codegraph',kind:'add',strategy:jsonFragment,value:{command:'codegraph'}}]}]);
 expect(applyGlobalContextRefresh(preflightGlobalContextRefresh(root,home,['codex','claude'],'en'),home).status).toBe('ok');
 for(const path of Object.keys(seeds)) expect(readFileSync(join(home,path),'utf8'),path).not.toBe(seeds[path]![0]);
 const result=runUserUninstall({target:'both',env});
 expect(result.exitCode,result.lines.join('\n')).toBe(0);
 expect(Object.keys(seeds).map((path)=>result.items.find((item)=>item.path===join(home,path))?.action)).toEqual(Object.keys(seeds).map(()=>'restored'));
 expect(hostSnapshot(home)).toEqual(before);
}));
test('uninstall retires a deleted rules file record without restoring the file',()=>fixture((home,env)=>{
 const path=join(home,'.claude/CLAUDE.md');
 put(home,'.claude/CLAUDE.md','user notes');
 const plan=preflightGlobalContextRefresh(join(import.meta.dir,'../..'),home,['claude'],'en');
 expect(applyGlobalContextRefresh(plan,home).status).toBe('ok');
 const before=ledger(home);
 rmSync(path);
 const dryRun=runUserUninstall({target:'claude',env,dryRun:true});
 expect(dryRun.exitCode).toBe(0);
 expect(dryRun.lines).toContain(`[note] ${path}: file already absent`);
 expect(ledger(home)).toEqual(before);
 const result=runUserUninstall({target:'claude',env});
 expect(result.exitCode).toBe(0);
 expect(result.items).toEqual(dryRun.items);
 expect(existsSync(path)).toBe(false);
 const {files,fragments}=ledger(home);
 expect({files,fragments}).toEqual({files:{},fragments:[]});
}));
test.each(['deleted','dangling link'] as const)('a %s config.toml with an active legacy receipt plans the same in the dry run and in the uninstall',(shape)=>fixture((home,env)=>{
 const path=join(home,'.codex/config.toml');
 put(home,'.repo-harness/configuration-restore.json',JSON.stringify({protocol:1,changes:[{path,selector:'default_mode_request_user_input',before:null,installed:'default_mode_request_user_input = true\n',active:true}]}));
 // A dangling link is still there, so its file is not absent: the records stay, in the preview as in the apply.
 const target=join(home,'dotfiles/config.toml');
 if(shape==='dangling link'){mkdirSync(join(home,'.codex'),{recursive:true});symlinkSync(target,path);}
 const dryRun=runUserUninstall({target:'codex',env,dryRun:true});
 expect(dryRun.lines).toContain(shape==='deleted'?`[note] ${path}: file already absent`:`[unresolved] ${target}: changed since rh wrote it; preserved: default_mode_request_user_input`);
 const result=runUserUninstall({target:'codex',env});
 expect({status:result.status,items:result.items}).toEqual({status:dryRun.status,items:dryRun.items});
 expect({status:result.status,link:lstatSync(path,{throwIfNoEntry:false})?.isSymbolicLink()??false}).toEqual(shape==='deleted'?{status:'complete',link:false}:{status:'partial',link:true});
}));
test('a revert whose result would not equal the known baseline writes nothing, exits 2 and keeps the install state, the record and its vault copy',()=>fixture((home,env)=>{
 const path=join(home,'.codex/config.toml');put(home,'.codex/config.toml','model = "user"\n');
 rhWritesInputMode(env,path);
 profile(home,[]);
 const written=readFileSync(path,'utf8');const recorded=ledger(home);
 // A ledger whose baseline does not match the reverted bytes, as a wrong strategy result would give.
 const wrong={...recorded,files:{[path]:{...recorded.files[path],baseline:{state:'known',existed:true,sha256:`sha256:${'1'.repeat(64)}`}}}};
 writeFileSync(join(home,'.repo-harness/config/ledger.json'),JSON.stringify(wrong));
 put(home,'.codex/rules/anti-patterns.md','edited');seedPathRecords({HOME:home},{[pathRecordKey(env,join(home,'.codex/rules/anti-patterns.md'))]:{owner:'core',host:'codex',kind:'created',baseline:{state:'unknown'},committed:ownedFile('','owned').committed}});
 const result=runUserUninstall({target:'both',env});
 expect({exitCode:result.exitCode,status:result.status}).toEqual({exitCode:2,status:'failed'});
 expect(result.lines).toContain(`[failed] ${path}: host_config_restore_mismatch: the reverted file would not equal the file before rh; nothing written, the ledger record and its vault copy kept`);
 expect(result.items.some((item)=>item.action==='unresolved')).toBe(true);
 expect([readFileSync(path,'utf8'),ledger(home).files[path],existsSync(join(home,'.repo-harness/install-state.json'))]).toEqual([written,wrong.files[path],true]);
 expect(readdirSync(join(home,'.repo-harness/config/vault'))).toContain(String(wrong.files[path].backup).slice('sha256:'.length));
}));
test('--remove-edited-block takes out an edited rules block after a whole-file copy; the dry run copies nothing, and an unbalanced block is kept',()=>fixture((home,env)=>{
 const path=join(home,'.claude/CLAUDE.md');put(home,'.claude/CLAUDE.md','claude notes');
 expect(applyGlobalContextRefresh(preflightGlobalContextRefresh(join(import.meta.dir,'../..'),home,['claude'],'en'),home).status).toBe('ok');
 writeFileSync(path,readFileSync(path,'utf8').replace('## Reporting','- My own rule.\n\n## Reporting')+'\nlater\n');
 const edited=readFileSync(path,'utf8');const vault=join(home,'.repo-harness/config/vault');const copies=()=>existsSync(vault)?readdirSync(vault).sort():[];const before=copies();
 const dryRun=runUserUninstall({target:'claude',env,dryRun:true,removeEditedBlocks:[path]});
 expect([dryRun.exitCode,readFileSync(path,'utf8'),copies()]).toEqual([0,edited,before]);
 const result=runUserUninstall({target:'claude',env,removeEditedBlocks:[path]});
 expect(result.exitCode,result.lines.join('\n')).toBe(0);
 expect(readFileSync(path,'utf8')).toBe('claude notes\nlater\n');
 const copy=ledger(home).recovery[0].sha256.slice('sha256:'.length);
 expect(result.lines).toContain(`[reverted] ${path}: the global-working-rules block went on your word; whole-file copy: ${join(vault,copy)}`);
 expect(readFileSync(join(vault,copy),'utf8')).toBe(edited);
 expect(ledger(home).files).toEqual({});
 // An unbalanced block: no copy and no write.
 expect(applyGlobalContextRefresh(preflightGlobalContextRefresh(join(import.meta.dir,'../..'),home,['claude'],'en'),home).status).toBe('ok');
 appendFileSync(path,'\n<!-- END: repo-harness global-working-rules -->\n');
 const unbalanced=readFileSync(path,'utf8');const kept=copies();
 const refused=runUserUninstall({target:'claude',env,removeEditedBlocks:[path]});
 expect([refused.exitCode,readFileSync(path,'utf8'),copies()]).toEqual([1,unbalanced,kept]);
}));
test.each([
 ['.claude/CLAUDE.md',`user-before\n${RULES_BLOCK.replace('## Reporting','- My own rule.\n\n## Reporting')}\n`,'managed rules block'],
])('an edited managed block in %s keeps the file byte-identical and is unresolved',(path,content,name)=>fixture((home,env)=>{
 put(home,path,content);
 const result=runUserUninstall({target:'both',env});
 expect(result.exitCode).toBe(1);expect(readFileSync(join(home,path),'utf8')).toBe(content);
 expect(result.lines).toContain(`[unresolved] ${join(home,path)}: ${name} was edited; preserved. Move your rules outside the markers, then delete the block.`);
}));

test('a protocol 3 manifest with codegraph-config-projection fails closed with 0.40.2 recovery in dry-run and apply without mutating host files',()=>fixture((home,env)=>{
 const path=join(home,'.codex/config.toml');
 const content='model = "user"\n[mcp_servers.codegraph]\ncommand = "cg"\n';
 put(home,'.codex/config.toml',content);
 legacyProfile(home,path,'[mcp_servers.codegraph]\ncommand = "cg"');
 const statePath=installStateFixturePath(env);
 const beforeHosts=hostTree(home);
 const beforeState=readFileSync(statePath,'utf8');
 for(const dryRun of [true,false]){
  const result=runUserUninstall({target:'both',env,dryRun});
  expect(result.exitCode,String(dryRun)).not.toBe(0);
  expect(result.lines.join('\n'),String(dryRun)).toContain('bun add -g repo-harness@0.40.2 --no-cache');
 }
 expect(hostTree(home)).toBe(beforeHosts);
 expect(readFileSync(statePath,'utf8')).toBe(beforeState);
}));
test('a reverted record cannot delete a user same-value setting after no-op reinstall',()=>fixture((home,env)=>{
 const path=join(home,'.codex/config.toml');
 rhWritesInputMode(env,path);
 expect(runUserUninstall({target:'codex',env}).status).toBe('complete');
 put(home,'.codex/config.toml','default_mode_request_user_input = true\n');
 // A user's `true` gives no request, so rh takes no new ownership.
 expect(requestUserInputFragment(readFileSync(path,'utf8'))).toBeNull();
 const result=runUserUninstall({target:'codex',env});
 expect(readFileSync(path,'utf8')).toContain('true');expect(result.status).toBe('complete');
}));

/** The entries outside ~/.repo-harness/, where an uninstall keeps its own state. */
function hostTree(home:string){return readdirSync(home,{recursive:true}).map(String).filter((path)=>!path.startsWith('.repo-harness')).sort().map((path)=>{const stat=lstatSync(join(home,path));return stat.isFile()?`${path}:${createHash('sha256').update(readFileSync(join(home,path))).digest('hex')}`:path;}).join('\n');}
/** The hc step of a fresh install from a fake pinned release: the real producer of the herdr-core tool record. */
async function installHerdrCore(root:string,env:NodeJS.ProcessEnv,windows:boolean){
 const pkg=join(root,'pkg'),release=join(root,'release');mkdirSync(pkg);mkdirSync(release);
 writeFileSync(join(pkg,windows?'herdr-core.exe':'herdr-core'),`#!/bin/sh\necho "hc ${HC_MIN_VERSION}"\n`,{mode:0o755});
 if(windows){mkdirSync(join(pkg,'conpty'));writeFileSync(join(pkg,'conpty','conpty.dll'),'dll\n');writeFileSync(join(env.SystemRoot!,'System32','tar.exe'),'#!/bin/sh\nexec tar "$@"\n',{mode:0o755});}
 expect(spawnSync('tar',['-czf',join(release,'asset'),'-C',pkg,'.']).status).toBe(0);
 const server=startFakeHcRelease(root,release);
 try{
  const asset={url:`http://127.0.0.1:${await server.port}/asset`,sha256:createHash('sha256').update(readFileSync(join(release,'asset'))).digest('hex')};
  const {step}=ensureHerdrCore({cwd:root,env,command:'install',platform:windows?'win32-x64':'darwin-arm64',minVersion:HC_MIN_VERSION,assets:{'macos-aarch64':asset,'windows-x86_64':asset}});
  expect(step.status,step.detail).toBe('ok');
 }finally{server.stop();}
}
// Ownership probes (#2853): P2 `edited` (the entry differs: it and its record stay); P1 `absent` (the entry is gone at a read: its record
// goes, and a later re-created entry is not rh's); P4 `rolled-back` (a release, then the transaction rollback, then a hand reinstall of
// identical bytes: no claim comes back). P3 (a claim needs the bytes on disk now) is the producer's: the hc update and Bun import cases.
test.each([
 {platform:'unix',change:'none'},{platform:'windows',change:'none'},
 {platform:'unix',change:'edited'},{platform:'windows',change:'edited'},
 {platform:'unix',change:'absent'},{platform:'windows',change:'absent'},
 {platform:'unix',change:'rolled-back'},
])('a fresh hc install: the uninstall keeps it with one kept line and releases only the entries that are gone ($platform, $change)',async({platform,change})=>{
 const edited=change==='edited';
 const root=realpathSync(mkdtempSync(join(tmpdir(),'user-uninstall-tools-'))),home=join(root,'home'),windows=platform==='windows';
 const systemRoot=join(root,'Windows'),registry=join(root,'registry.json');
 mkdirSync(home);mkdirSync(join(systemRoot,'System32'),{recursive:true});
 const env:NodeJS.ProcessEnv={...process.env,HOME:home,GIT_CONFIG_NOSYSTEM:'1',PATH:'/usr/bin:/bin',SystemRoot:systemRoot,LOCALAPPDATA:join(home,'AppData','Local')};delete env.XDG_STATE_HOME;delete env.XDG_CONFIG_HOME;
 writeFakeUserPathPowershell(join(systemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),registry,join(root,'powershell.log'));
 const userPath={existed:true,kind:'ExpandString',raw:'%USERPROFILE%\\bin'};writeFileSync(registry,JSON.stringify(userPath));
 const dir=windows?join(home,'AppData','Local','Programs','herdr-core'):join(home,'.local','bin');
 const shared=(result:ReturnType<typeof runUserUninstall>)=>result.items.filter((item)=>item.action==='kept'&&item.reason.startsWith('shared tools'));
 const keptLine=(summary:string)=>({path:join(home,'.repo-harness/config/ledger.json'),action:'kept' as const,reason:`shared tools that rh installed stay: herdr-core ${HC_MIN_VERSION} (${summary}`});
 const files=windows?'herdr-core.exe, conpty, hc.exe)':'herdr-core, hc)';
 try{
  await installHerdrCore(root,env,windows);
  const installed=hostTree(home),registryInstalled=readFileSync(registry,'utf8');
  const kept=runUserUninstall({target:'both',env});
  expect(shared(kept)).toEqual([keptLine(windows?`${files} and its user PATH entry`:files)]);
  expect([kept.exitCode,hostTree(home),readFileSync(registry,'utf8')]).toEqual([0,installed,registryInstalled]);
  const recorded=ledger(home).tools;
  if(change==='absent'){
   // The entry is gone at the next read, which releases it; then the same bytes or text come back.
   const copies=windows?null:['herdr-core','hc'].map((name)=>[name,lstatSync(join(dir,name)).isSymbolicLink()]as const);const bytes=windows?null:readFileSync(join(dir,'herdr-core'));
   if(windows)writeFileSync(registry,JSON.stringify(userPath));else{rmSync(join(dir,'hc'));rmSync(join(dir,'herdr-core'));}
   const released=runUserUninstall({target:'both',env});
   const gone=windows?[`HKCU\\Environment\\Path: ${dir}`]:[join(dir,'herdr-core'),join(dir,'hc')];
   expect(released.items.filter((item)=>item.action==='note'&&item.reason.includes('already absent')).map((item)=>item.path).sort()).toEqual(gone.sort());
   if(windows)writeFileSync(registry,JSON.stringify({...userPath,raw:`${userPath.raw};${dir}`}));
   else{writeFileSync(join(dir,'herdr-core'),bytes!,{mode:0o755});symlinkSync('herdr-core',join(dir,'hc'));expect(copies).toEqual([['herdr-core',false],['hc',true]]);}
  }
  if(change==='rolled-back'){
   // The release is a fact: the rollback of the transaction that made it does not bring the claims back.
   const save=join(root,'saved');cpSync(dir,save,{recursive:true,verbatimSymlinks:true});
   const snapshot=readFileSync(join(home,'.repo-harness/config/ledger.json'));
   rmSync(join(dir,'hc'));rmSync(join(dir,'herdr-core'));
   openHostConfigGate({env}).releaseAbsentTools(null);
   expect(rollbackHostConfigTransaction(hostConfigPathsAt(join(home,'.repo-harness')),snapshot,mkdtempSync(join(root,'tx-'))).unresolved).toEqual([]);
   for(const name of readdirSync(save))cpSync(join(save,name),join(dir,name),{recursive:true,verbatimSymlinks:true});
  }
  if(edited&&windows)writeFileSync(registry,JSON.stringify({...userPath,raw:`${userPath.raw};${dir.toUpperCase()}`}));
  if(edited&&!windows){appendFileSync(join(dir,'herdr-core'),'# user patch\n');writeFileSync(join(dir,'other-tool'),'user\n');}
  const before=hostTree(home),registryBefore=readFileSync(registry,'utf8');
  const again=runUserUninstall({target:'both',env});
  // The uninstall changes no tool file and no PATH value; only the ledger can change.
  expect([hostTree(home),readFileSync(registry,'utf8')]).toEqual([before,registryBefore]);
  if(change==='absent'&&windows){
   // The files stay recorded; the re-added PATH entry is not rh's.
   expect([again.exitCode,shared(again)]).toEqual([0,[keptLine(files)]]);
   expect(Object.keys(ledger(home).tools['herdr-core'])).not.toContain('path_entry');
  }else if(change==='absent'||change==='rolled-back'){
   expect([again.exitCode,shared(again),ledger(home).tools]).toEqual([0,[],{}]);
  }else{
   expect([again.exitCode,shared(again),ledger(home).tools]).toEqual([0,[keptLine(windows?`${files} and its user PATH entry`:files)],recorded]);
  }
 }finally{rmSync(root,{recursive:true,force:true});}
},30_000);
// --with-tools (#2853): an entry goes only while it holds what rh wrote; the PATH entry only while it is the one recorded text in the
// recorded kind. P2: `edited`, `kind` (kept, with the record). P1: `absent` (a release; a later entry is not rh's). P4 (one ledger write
// retires every claim before the first unlink or registry write): `ledger write fails` (nothing goes, the claims stay), `unlink fails` and
// `registry write fails` (the entry stays with no claim, so a later run keeps it). `preexisting`: an hc on PATH before install gets no record.
// The Windows conpty tree is never removed: its record goes in the same write, and it is reported `kept`.
test.each([
 {platform:'unix',change:'none'},{platform:'windows',change:'none'},{platform:'windows',change:'created value'},{platform:'unix',change:'dry run'},{platform:'unix',change:'bun absent'},
 {platform:'unix',change:'edited'},{platform:'windows',change:'edited'},{platform:'windows',change:'kind'},{platform:'windows',change:'replaced link'},{platform:'windows',change:'stopped'},{platform:'unix',change:'absent'},
 {platform:'unix',change:'preexisting'},{platform:'unix',change:'ledger write fails'},{platform:'unix',change:'unlink fails'},{platform:'windows',change:'registry write fails'},
])('rh uninstall --with-tools removes the herdr-core entries and the PATH entry that still hold what rh wrote ($platform, $change)',async({platform,change})=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'user-uninstall-with-tools-'))),home=join(root,'home'),windows=platform==='windows';
 const systemRoot=join(root,'Windows'),registry=join(root,'registry.json'),userBin=join(root,'user-bin');
 mkdirSync(home);mkdirSync(join(systemRoot,'System32'),{recursive:true});
 const env:NodeJS.ProcessEnv={...process.env,HOME:home,GIT_CONFIG_NOSYSTEM:'1',PATH:'/usr/bin:/bin',SystemRoot:systemRoot,LOCALAPPDATA:join(home,'AppData','Local')};delete env.XDG_STATE_HOME;delete env.XDG_CONFIG_HOME;
 writeFakeUserPathPowershell(join(systemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),registry,join(root,'powershell.log'));
 const userPath={existed:true,kind:'ExpandString',raw:'%USERPROFILE%\\bin;C:\\Tools'};
 if(change!=='created value')writeFileSync(registry,JSON.stringify(userPath));
 if(change==='preexisting'){mkdirSync(userBin);writeFileSync(join(userBin,'hc'),`#!/bin/sh\necho "hc ${HC_MIN_VERSION}"\n`,{mode:0o755});env.PATH=`${userBin}:${env.PATH}`;}
 const dir=windows?join(home,'AppData','Local','Programs','herdr-core'):join(home,'.local','bin');
 const config=join(home,'.repo-harness','config');
 const withTools=(dryRun=false)=>runUserUninstall({target:'both',env,withTools:true,dryRun});
 const toolItems=(result:ReturnType<typeof runUserUninstall>)=>result.items.filter((item)=>item.reason.startsWith('herdr-core: ')).map((item)=>[item.path,item.action]);
 const locked=(path:string,run:()=>ReturnType<typeof runUserUninstall>)=>{chmodSync(path,0o500);try{return run();}finally{chmodSync(path,0o700);}};
 const label=`HKCU\\Environment\\Path: ${dir}`;
 const entries=windows?['herdr-core.exe','conpty','hc.exe']:['herdr-core','hc'];
 try{
  await installHerdrCore(root,env,windows);
  const installedRegistry=existsSync(registry)?readFileSync(registry,'utf8'):null;
  const removedAll=[...entries.map((name)=>[join(dir,name),name==='conpty'?'kept':'restored']),...(windows?[[label,'reverted']]:[])];
  if(change==='none'||change==='created value'||change==='dry run'||change==='bun absent'){
   // Bun is never removed, but a recorded Bun binary that is gone loses its record in the same run.
   const bun=join(home,'.bun','bin','bun');
   if(change==='bun absent'){const file=join(config,'ledger.json'),state=JSON.parse(readFileSync(file,'utf8'));state.tools.bun={installed_by:'rh-bootstrap',version:'1.3.0',paths:{[bun]:{committed:{type:'file',sha256:`sha256:${'0'.repeat(64)}`}}},directories:[],removable:false};writeFileSync(file,JSON.stringify(state));}
   const preview=change==='dry run'?withTools(true):null;
   if(preview){expect([toolItems(preview),existsSync(join(dir,'hc'))]).toEqual([removedAll,true]);}
   const result=withTools();
   expect([result.exitCode,toolItems(result),windows?readdirSync(dir):hostTree(home),ledger(home).tools]).toEqual([0,removedAll,windows?['conpty']:'',{}]);
   if(change==='bun absent')expect(result.items.filter((item)=>item.reason.startsWith('bun: ')||item.reason.includes('shared tools'))).toEqual([{path:bun,action:'note',reason:'bun: already absent; the tool record goes'}]);
   // The PATH value keeps its kind and the other entries; a value that rh created is deleted.
   if(windows)expect(existsSync(registry)?JSON.parse(readFileSync(registry,'utf8')):null).toEqual(change==='created value'?null:userPath);
   return;
  }
  if(change==='preexisting'){
   const result=withTools();
   expect([result.exitCode,toolItems(result),readFileSync(join(userBin,'hc'),'utf8'),existsSync(dir)]).toEqual([0,[],`#!/bin/sh\necho "hc ${HC_MIN_VERSION}"\n`,false]);
   return;
  }
  if(change==='edited'&&!windows){appendFileSync(join(dir,'herdr-core'),'# user patch\n');writeFileSync(join(dir,'other-tool'),'user\n');}
  if(change==='edited'&&windows)writeFileSync(registry,JSON.stringify({...userPath,raw:`${userPath.raw};${dir.toUpperCase()}`}));
  if(change==='kind')writeFileSync(registry,JSON.stringify({...JSON.parse(installedRegistry!),kind:'String'}));
  if(change==='stopped'){
   // GK-3235-2: the ledger as a stop at the registry write leaves it (after the entries went, before the directory removal) holds no
   // directory claim, so a retry leaves the directory that the user created again, empty.
   writeFileSync(`${registry}.fail`,`stop:${join(config,'ledger.json')}`);
   withTools();
   rmSync(`${registry}.fail`);
   writeFileSync(join(config,'ledger.json'),readFileSync(`${registry}.at-stop`));
   // The user removes the kept conpty tree by hand, as the report says.
   rmSync(join(dir,'conpty'),{recursive:true});
   expect([readdirSync(dir),ledger(home).tools]).toEqual([[],{}]);
   const retry=withTools();
   expect([retry.exitCode,toolItems(retry),existsSync(dir)]).toEqual([0,[],true]);
   return;
  }
  if(change==='replaced link'){
   // GK-3235-1: the user replaces the hc.exe hard link with a copy of the same binary between two runs; the copy is not rh's.
   rmSync(join(dir,'hc.exe'));copyFileSync(join(dir,'herdr-core.exe'),join(dir,'hc.exe'));
   const result=withTools();
   expect([result.exitCode,toolItems(result),readdirSync(dir).sort(),Object.keys(ledger(home).tools['herdr-core'].paths)])
    .toEqual([1,[[join(dir,'herdr-core.exe'),'restored'],[join(dir,'conpty'),'kept'],[join(dir,'hc.exe'),'unresolved'],[label,'reverted']],['conpty','hc.exe'],[join(dir,'hc.exe')]]);
   return;
  }
  if(change==='edited'||change==='kind'){
   const registryBefore=readFileSync(registry,'utf8');
   const result=withTools();
   const record=ledger(home).tools['herdr-core'];
   if(windows){
    expect([result.exitCode,toolItems(result),existsSync(dir),readFileSync(registry,'utf8'),Object.keys(record.paths),record.path_entry.entry,record.directories])
     .toEqual([1,[...removedAll.slice(0,-1),[label,'unresolved']],true,registryBefore,[],dir,[]]);
    // GK-3235-2: the directory claims went in the one ledger write, so the kept PATH entry brings no later run back to the directory,
    // which is empty after the user removes the kept conpty tree by hand.
    rmSync(join(dir,'conpty'),{recursive:true});
    const retry=withTools();
    expect([retry.exitCode,toolItems(retry),existsSync(dir)]).toEqual([1,[[label,'unresolved']],true]);
   }else{
    expect([result.exitCode,toolItems(result),readdirSync(dir).sort(),Object.keys(record.paths)])
     .toEqual([1,[[join(dir,'herdr-core'),'unresolved'],[join(dir,'hc'),'restored']],['herdr-core','other-tool'],[join(dir,'herdr-core')]]);
   }
   return;
  }
  if(change==='absent'){
   const bytes=readFileSync(join(dir,'herdr-core'));
   rmSync(join(dir,'hc'));rmSync(join(dir,'herdr-core'));
   const released=withTools();
   expect([released.exitCode,toolItems(released),ledger(home).tools]).toEqual([0,[[join(dir,'herdr-core'),'note'],[join(dir,'hc'),'note']],{}]);
   // The empty directories that rh created went with the release.
   mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'herdr-core'),bytes,{mode:0o755});symlinkSync('herdr-core',join(dir,'hc'));
  }
  if(change==='ledger write fails'){
   const failed=locked(config,withTools);
   expect([failed.exitCode,readdirSync(dir).sort(),Object.keys(ledger(home).tools['herdr-core'].paths).sort()]).toEqual([1,['hc','herdr-core'],[join(dir,'hc'),join(dir,'herdr-core')]]);
   expect(failed.items.some((item)=>item.action==='unresolved'&&item.reason.startsWith('uninstall incomplete'))).toBe(true);
   // The claims stayed, so a later run removes the entries.
   const result=withTools();
   expect([result.exitCode,toolItems(result),hostTree(home)]).toEqual([0,removedAll,'']);
   return;
  }
  if(change==='unlink fails'){
   const failed=locked(dir,withTools);
   // Each entry has one item, and it says that the entry stays.
   expect([failed.exitCode,toolItems(failed),readdirSync(dir).sort(),ledger(home).tools]).toEqual([1,[[join(dir,'herdr-core'),'unresolved'],[join(dir,'hc'),'unresolved']],['hc','herdr-core'],{}]);
   expect(failed.items.filter((item)=>item.reason.includes('could not be removed (EACCES)')).map((item)=>item.path)).toEqual([join(dir,'herdr-core'),join(dir,'hc')]);
  }
  if(change==='registry write fails'){
   writeFileSync(`${registry}.fail`,'write');
   const failed=withTools();
   rmSync(`${registry}.fail`);
   expect([failed.exitCode,toolItems(failed),existsSync(dir),readFileSync(registry,'utf8'),ledger(home).tools]).toEqual([1,[...removedAll.slice(0,-1),[label,'unresolved']],true,installedRegistry,{}]);
   expect(failed.items.filter((item)=>item.action==='unresolved'&&item.path===label).map((item)=>item.reason)).toEqual(['herdr-core: the user Path write exited with status 1; rh no longer records the entry; remove it by hand']);
  }
  // No claim is left: the entries that stay or come back by hand are not rh's.
  const before=hostTree(home),registryBefore=existsSync(registry)?readFileSync(registry,'utf8'):null;
  const again=withTools();
  expect([again.exitCode,toolItems(again),hostTree(home),existsSync(registry)?readFileSync(registry,'utf8'):null]).toEqual([0,[],before,registryBefore]);
 }finally{rmSync(root,{recursive:true,force:true});}
},30_000);

test.each(['antigravity', 'both'] as const)('uninstall --target %s reverts the recorded Antigravity MCP server', (target) => fixture((home, env) => {
 const user = { custom: { command: 'custom-server' } };
 const path = antigravityMcpConfigPath(env);
 const base = JSON.stringify({ mcpServers: user });
 const edit = jsonFragment.apply(base, 'mcpServers.codegraph', { command: 'codegraph', args: ['serve', '--mcp', '--path', '.'] });
 const installed = base.slice(0, edit.at) + edit.inserted + base.slice(edit.at + edit.removed.length);
 const range = jsonFragment.locate(installed, 'mcpServers.codegraph')!;
 put(home, '.gemini/config/mcp_config.json', installed);
 openHostConfigGate({ env }).adopt(path, {
  backup: null, externalChange: false,
  fragments: [{ owner: 'architecture', selector: 'mcpServers.codegraph', kind: 'add', inserted: installed.slice(range.start, range.end) }],
 });
 expect(ledger(home).files[antigravityMcpConfigHostPath(env)].backup).toBeNull();
 const preview = runUserUninstall({ target, dryRun: true, env });
 expect(preview.items).toContainEqual(expect.objectContaining({ path: antigravityMcpConfigHostPath(env), action: 'reverted' }));
 expect(readFileSync(path, 'utf8')).toBe(installed);
 expect(runUserUninstall({ target, env }).status).toBe('complete');
 expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ mcpServers: user });
 expect(ledger(home).files[antigravityMcpConfigHostPath(env)]).toBeUndefined();
}));

test.each(['absent', 'edited', 'recreated', 'restored', 'linked'] as const)('Antigravity MCP uninstall preserves the file boundary when %s', (state) => fixture((home, env) => {
 if (state === 'linked' && process.platform === 'win32') return;
 const path = antigravityMcpConfigPath(env);
 const user = '{"mcpServers":{"personal":{"command":"my-tool"}}}';
 const edit = jsonFragment.apply(user, 'mcpServers.codegraph', { command: 'codegraph-bin' });
 const installed = user.slice(0, edit.at) + edit.inserted + user.slice(edit.at + edit.removed.length);
 const range = jsonFragment.locate(installed, 'mcpServers.codegraph')!;
 put(home, '.gemini/config/mcp_config.json', installed);
 openHostConfigGate({ env }).adopt(path, {
  backup: null, externalChange: false,
  fragments: [{ owner: 'architecture', selector: 'mcpServers.codegraph', kind: 'add', inserted: installed.slice(range.start, range.end) }],
 });
 const edited = installed.replace('codegraph-bin', 'user-managed-bin');
 if (state === 'absent') rmSync(path);
 if (state === 'edited') writeFileSync(path, edited);
 if (state === 'recreated') { rmSync(path); writeFileSync(path, installed); }
 if (state === 'restored') writeFileSync(path, user);
 if (state === 'linked') { rmSync(path); put(home, 'linked.json', installed); symlinkSync(join(home, 'linked.json'), path); }
 const result = runUserUninstall({ target: 'antigravity', env });
 const kept = state === 'edited' || state === 'linked';
 expect(result.status).toBe(kept ? 'partial' : 'complete');
 expect(Boolean(ledger(home).files[antigravityMcpConfigHostPath(env)])).toBe(kept);
 if (state === 'absent') expect(existsSync(path)).toBe(false);
 else if (state === 'linked') {
  expect(lstatSync(path).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(home, 'linked.json'), 'utf8')).toBe(installed);
 } else if (state === 'edited') expect(readFileSync(path, 'utf8')).toBe(edited);
 else expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(JSON.parse(user));
}));

test.skipIf(process.platform === 'win32')('Antigravity uninstall removes hooks, rules block, and skills while preserving user text, user skills, and ~/.gemini/config', () => {
 withTempHome('user-uninstall-antigravity', (home) => {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, BUN_INSTALL: join(home, '.bun') };
  const configDir = join(home, '.gemini', 'config');
  const hooks = join(configDir, 'hooks.json');
  const rules = join(configDir, 'AGENTS.md');
  const skillsDir = join(configDir, 'skills');
  const userSkill = join(skillsDir, 'my-custom-skill');
  mkdirSync(userSkill, { recursive: true });
  writeFileSync(join(userSkill, 'SKILL.md'), '# My custom skill\n');
  writeFileSync(hooks, '{"custom":{"enabled":true}}\n');
  const userProse = '# Personal Antigravity Rules\n\nKeep this section.\n';
  writeFileSync(rules, userProse);

  // Install Antigravity without any install-state.json (Antigravity-only user).
  expect(runInstall({ target: 'antigravity', location: 'global', reportLanguage: 'zh-CN' }).exitCode).toBe(0);
  expect(existsSync(join(home, '.repo-harness', 'install-state.json'))).toBe(false);
  expect(lstatSync(join(skillsDir, 'repo-harness')).isSymbolicLink()).toBe(true);
  expect(readFileSync(rules, 'utf8')).toContain('<!-- BEGIN: repo-harness global-working-rules -->');

  // Uninstalling --target codex leaves Antigravity untouched.
  expect(runUserUninstall({ target: 'codex', env }).exitCode).toBe(0);
  expect(lstatSync(join(skillsDir, 'repo-harness')).isSymbolicLink()).toBe(true);
  expect(JSON.parse(readFileSync(hooks, 'utf8'))['repo-harness']).toBeDefined();

  // Dry run writes nothing.
  const beforeDry = readFileSync(rules, 'utf8');
  const dry = runUserUninstall({ target: 'antigravity', dryRun: true, env });
  expect(dry.exitCode).toBe(0);
  expect(readFileSync(rules, 'utf8')).toBe(beforeDry);
  expect(lstatSync(join(skillsDir, 'repo-harness')).isSymbolicLink()).toBe(true);

  // Real --target antigravity uninstall removes rh-owned hooks, rules block, and skills; keeps user prose, user skill, and ~/.gemini/config.
  const removed = runUserUninstall({ target: 'antigravity', env });
  expect(removed.exitCode, removed.lines.join('\n')).toBe(0);
  expect(JSON.parse(readFileSync(hooks, 'utf8'))).toEqual({ custom: { enabled: true } });
  expect(readFileSync(rules, 'utf8')).toBe(userProse);
  expect(existsSync(join(skillsDir, 'repo-harness'))).toBe(false);
  expect(existsSync(join(skillsDir, 'repo-harness-check'))).toBe(false);
  expect(readFileSync(join(userSkill, 'SKILL.md'), 'utf8')).toBe('# My custom skill\n');
  expect(lstatSync(configDir).isDirectory()).toBe(true);
  expect(Object.values(ledger(home).paths).filter((r: any) => r.host === 'antigravity')).toEqual([]);
  expect(ledger(home).files[hooks]).toBeUndefined();
  expect(ledger(home).files[rules]).toBeUndefined();

  // Re-install Antigravity, edit inside AGENTS.md markers, and run --target both: edited block is preserved, hooks/skills removed.
  expect(runInstall({ target: 'antigravity', location: 'global' }).exitCode).toBe(0);
  const edited = readFileSync(rules, 'utf8').replace("Use the user's language for reports", 'Use custom edited wording');
  writeFileSync(rules, edited);
  const both = runUserUninstall({ target: 'both', env });
  expect(both.status).toBe('partial');
  expect(readFileSync(rules, 'utf8')).toBe(edited);
  expect(existsSync(join(skillsDir, 'repo-harness'))).toBe(false);
  expect(JSON.parse(readFileSync(hooks, 'utf8'))).toEqual({ custom: { enabled: true } });
  expect(lstatSync(configDir).isDirectory()).toBe(true);
 });
});

test.skipIf(process.platform === 'win32')('Antigravity uninstall reverts recorded seat agent files, preserves pre-existing agents dir and user agents, and fails closed on symlinked agents dir', () => {
 withTempHome('user-uninstall-antigravity-agents', (home) => {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, BUN_INSTALL: join(home, '.bun') };
  const configDir = join(home, '.gemini', 'config');
  const agentsDir = join(configDir, 'agents');
  const agentADir = join(agentsDir, 'rh-advisor-0123456789ab');
  const agentAFile = join(agentADir, 'agent.md');
  const agentBDir = join(agentsDir, 'rh-worker-abcdef012345');
  const agentBFile = join(agentBDir, 'agent.md');
  const agentBytes = Buffer.from('---\nname: rh-advisor-0123456789ab\n---\n', 'utf8');

  // Case 1: pre-existing user agentsDir stays even when empty after uninstalling the only rh agent file + dir.
  mkdirSync(agentsDir, { recursive: true });
  expect(runInstall({ target: 'antigravity', location: 'global' }).exitCode).toBe(0);
  openHostConfigGate({ env }).writePaths([{ path: agentAFile, owner: 'core', entry: { type: 'file', bytes: agentBytes, mode: 0o600 } }]);
  expect(ledger(home).directories).not.toContain(agentsDir);
  expect(ledger(home).directories).toContain(agentADir);

  // Uninstalling --target codex leaves Antigravity agent files untouched.
  expect(runUserUninstall({ target: 'codex', env }).exitCode).toBe(0);
  expect(existsSync(agentAFile)).toBe(true);

  const removedPreExisting = runUserUninstall({ target: 'antigravity', env });
  expect(removedPreExisting.exitCode, removedPreExisting.lines.join('\n')).toBe(0);
  expect(existsSync(agentAFile)).toBe(false);
  expect(existsSync(agentADir)).toBe(false);
  expect(lstatSync(agentsDir).isDirectory()).toBe(true);
  expect(readdirSync(agentsDir)).toEqual([]);
  expect(ledger(home).paths[agentAFile]).toBeUndefined();

  // Case 2: rh-created agentsDir is removed when empty, while user agents and edited rh agents are preserved.
  rmSync(agentsDir, { recursive: true, force: true });
  expect(runInstall({ target: 'antigravity', location: 'global' }).exitCode).toBe(0);
  openHostConfigGate({ env }).writePaths([
    { path: agentAFile, owner: 'core', entry: { type: 'file', bytes: agentBytes, mode: 0o600 } },
    { path: agentBFile, owner: 'core', entry: { type: 'file', bytes: agentBytes, mode: 0o600 } },
  ]);
  expect(ledger(home).directories).toContain(agentsDir);
  expect(ledger(home).directories).toContain(agentADir);

  // Symlinked agentsDir fails closed on both --target antigravity and --target both while skillsDir is clean.
  const parked = join(home, 'parked-agents');
  cpSync(agentsDir, parked, { recursive: true });
  rmSync(agentsDir, { recursive: true, force: true });
  symlinkSync(parked, agentsDir, 'dir');
  for (const target of ['antigravity', 'both'] as const) {
    const refused = runUserUninstall({ target, env });
    expect(refused.exitCode).not.toBe(0);
    expect(refused.lines.join('\n')).toContain('antigravity_hooks_path_linked');
    expect(existsSync(join(parked, 'rh-advisor-0123456789ab', 'agent.md'))).toBe(true);
  }
  rmSync(agentsDir);
  rmSync(parked, { recursive: true, force: true });
  // Re-establish clean rh-created agentsDir + edited agentB + unrecorded user agent.
  expect(runInstall({ target: 'antigravity', location: 'global' }).exitCode).toBe(0);
  openHostConfigGate({ env }).writePaths([
    { path: agentAFile, owner: 'core', entry: { type: 'file', bytes: agentBytes, mode: 0o600 } },
    { path: agentBFile, owner: 'core', entry: { type: 'file', bytes: agentBytes, mode: 0o600 } },
  ]);
  const userAgent = join(agentsDir, 'my-custom-agent');
  mkdirSync(userAgent, { recursive: true });
  writeFileSync(join(userAgent, 'agent.md'), '# user agent\n');
  const unrecordedSeatDir = join(agentsDir, 'rh-worker-0123456789ab');
  const unrecordedSeat = join(unrecordedSeatDir, 'agent.md');
  mkdirSync(unrecordedSeatDir);
  writeFileSync(unrecordedSeat, agentBytes);
  writeFileSync(agentBFile, '# user edited rh agent\n');

  const extra = join(agentsDir, 'rh-worker-111111111111', 'agent.md');
  const absent = join(agentsDir, 'rh-worker-222222222222', 'agent.md');
  const linked = join(agentsDir, 'rh-worker-333333333333', 'agent.md');
  openHostConfigGate({ env }).writePaths([extra, absent, linked].map(path => ({
    path, owner: 'core', entry: { type: 'file', bytes: agentBytes, mode: 0o600 },
  })));
  const notes = join(dirname(extra), 'user-notes.md');
  writeFileSync(notes, '# User notes');
  rmSync(absent);
  rmSync(linked);
  symlinkSync(agentBFile, linked);

  const seatItems = (result: ReturnType<typeof runUserUninstall>) => result.items.filter(item => item.path.startsWith(agentsDir));
  const preview = runUserUninstall({ target: 'both', env, dryRun: true });
  expect(existsSync(agentAFile)).toBe(true);
  expect(ledger(home).paths[absent]).toBeDefined();
  const partial = runUserUninstall({ target: 'both', env });
  expect(partial.status).toBe('partial');
  expect(seatItems(partial)).toEqual(seatItems(preview));
  expect(seatItems(preview)).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: agentADir, action: 'restored' }),
    expect.objectContaining({ path: dirname(extra), action: 'kept' }),
    expect.objectContaining({ path: absent, action: 'note' }),
    expect.objectContaining({ path: linked, action: 'unresolved' }),
  ]));
  expect(existsSync(agentADir)).toBe(false);
  expect(existsSync(extra)).toBe(false);
  expect(readFileSync(notes, 'utf8')).toBe('# User notes');
  expect(ledger(home).paths[absent]).toBeUndefined();
  expect(lstatSync(linked).isSymbolicLink()).toBe(true);
  expect(readFileSync(agentBFile, 'utf8')).toBe('# user edited rh agent\n');
  expect(readFileSync(join(userAgent, 'agent.md'), 'utf8')).toBe('# user agent\n');
  expect(readFileSync(unrecordedSeat)).toEqual(agentBytes);
  expect(partial.items).toContainEqual(expect.objectContaining({ path: unrecordedSeat, action: 'kept' }));
  expect(lstatSync(agentsDir).isDirectory()).toBe(true);
  expect(lstatSync(configDir).isDirectory()).toBe(true);

  // Clean rh-created agentsDir with only an untouched rh agent removes agent.md, agentDir, and agentsDir when empty and preserves ~/.gemini/config.
  rmSync(agentsDir, { recursive: true, force: true });
  rmSync(join(home, '.repo-harness', 'config', 'ledger.json'), { force: true });
  expect(runInstall({ target: 'antigravity', location: 'global' }).exitCode).toBe(0);
  openHostConfigGate({ env }).writePaths([{ path: agentAFile, owner: 'core', entry: { type: 'file', bytes: agentBytes, mode: 0o600 } }]);
  const cleaned = runUserUninstall({ target: 'antigravity', env });
  expect(cleaned.exitCode, cleaned.lines.join('\n')).toBe(0);
  expect(existsSync(agentAFile)).toBe(false);
  expect(existsSync(agentADir)).toBe(false);
  expect(existsSync(agentsDir)).toBe(false);
  expect(lstatSync(configDir).isDirectory()).toBe(true);

  // Unmanaged agents symlink without any recorded seat-agent path does not block targeted Antigravity uninstall.
  const externalAgents = join(home, 'external-user-agents');
  mkdirSync(externalAgents, { recursive: true });
  symlinkSync(externalAgents, agentsDir, 'dir');
  expect(runInstall({ target: 'antigravity', location: 'global' }).exitCode).toBe(0);
  const withoutAgents = runUserUninstall({ target: 'antigravity', env });
  expect(withoutAgents.exitCode, withoutAgents.lines.join('\n')).toBe(0);
  expect(lstatSync(agentsDir).isSymbolicLink()).toBe(true);
 });
});

test.skipIf(process.platform === 'win32')('Antigravity agent retirement keeps the original parent through rollback', () => {
  fixture((home, env) => {
    const agentDir = join(home, '.gemini', 'config', 'agents', 'rh-advisor-0123456789ab');
    const file = join(agentDir, 'agent.md');
    const bytes = Buffer.from('# Legacy advisor agent');
    const gate = openHostConfigGate({ env });
    gate.writePaths([{ path: file, owner: 'core', entry: { type: 'file', bytes, mode: 0o600 } }]);
    const plan = planAntigravitySeatAgentRetirement(env, ledger(home));
    const identity = observeEntryIdentity(agentDir);
    const failure = new Error('later host configuration step failed');
    expect(() => withHostConfigTransaction(env, undefined, transaction => {
      applyAntigravitySeatAgentRetirement(plan, env, transaction);
      expect(existsSync(file)).toBe(false);
      expect(observeEntryIdentity(agentDir)).toBe(identity);
      throw failure;
    })).toThrow(failure);
    expect(readFileSync(file)).toEqual(bytes);
    expect(observeEntryIdentity(agentDir)).toBe(identity);
    expect(ledger(home).directory_identities?.[agentDir]).toBe(identity);
  });
});

test.skipIf(process.platform === 'win32')('replacing an rh-created ~/.gemini/config/agents directory with a new empty directory is preserved and reported by Antigravity and full uninstall', () => {
  for (const target of ['antigravity', 'both'] as const) {
    fixture((home, env) => {
      const agentsDir = join(home, '.gemini', 'config', 'agents');
      const agentADir = join(agentsDir, 'rh-advisor-0123456789ab');
      const agentAFile = join(agentADir, 'agent.md');
      const agentBytes = Buffer.from('---\nname: rh-advisor-0123456789ab\n---\n', 'utf8');

      expect(runInstall({ target: 'antigravity', location: 'global' }).exitCode).toBe(0);
      expect(existsSync(agentsDir)).toBe(false);
      openHostConfigGate({ env }).writePaths([{ path: agentAFile, owner: 'core', entry: { type: 'file', bytes: agentBytes, mode: 0o600 } }]);
      const createdId = observeEntryIdentity(agentsDir);
      expect(ledger(home).directories).toContain(agentsDir);
      expect(ledger(home).directory_identities?.[agentsDir]).toBe(createdId);

      // Move the rh-created agents dir aside and create a fresh empty user directory at the original path.
      const movedAside = join(home, 'agents-moved-aside');
      renameSync(agentsDir, movedAside);
      mkdirSync(agentsDir);
      const replacementId = observeEntryIdentity(agentsDir);
      expect(replacementId).not.toBe(createdId);

      const result = runUserUninstall({ target, env });
      expect(result.exitCode, result.lines.join('\n')).toBe(0);
      expect(lstatSync(agentsDir).isDirectory()).toBe(true);
      expect(observeEntryIdentity(agentsDir)).toBe(replacementId);
      expect(result.items).toContainEqual(expect.objectContaining({ path: agentsDir, action: 'kept' }));
      expect(ledger(home).directories).not.toContain(agentsDir);
      expect(ledger(home).directory_identities).toBeUndefined();
    });
  }
});

test.skipIf(process.platform === 'win32')('replacing agent.md inode or agentDir identity keeps the user entry and reports it without recursive deletion', () => {
  // Case A (R2 P1-agent-file-replacement-identity): same-bytes inode replacement of agent.md keeps agent.md and its directories.
  fixture((home, env) => {
    const agentsDir = join(home, '.gemini', 'config', 'agents');
    const agentDir = join(agentsDir, 'rh-advisor-0123456789ab');
    const agentFile = join(agentDir, 'agent.md');
    const agentBytes = Buffer.from('---\nname: rh-advisor-0123456789ab\n---\n', 'utf8');

    expect(runInstall({ target: 'antigravity', location: 'global' }).exitCode).toBe(0);
    openHostConfigGate({ env }).writePaths([{ path: agentFile, owner: 'core', entry: { type: 'file', bytes: agentBytes, mode: 0o600 } }]);
    const origFileId = observeEntryIdentity(agentFile);

    const siblingCopy = join(home, 'agent-sibling.md');
    writeFileSync(siblingCopy, agentBytes);
    renameSync(siblingCopy, agentFile);
    const replacedFileId = observeEntryIdentity(agentFile);
    expect(replacedFileId).not.toBe(origFileId);

    const dry = runUserUninstall({ target: 'antigravity', dryRun: true, env });
    expect(dry.status).toBe('partial');
    expect(dry.items).toContainEqual(expect.objectContaining({ path: agentFile, action: 'unresolved' }));

    const applied = runUserUninstall({ target: 'antigravity', env });
    expect(applied.status).toBe('partial');
    expect(applied.exitCode).toBe(1);
    expect(observeEntryIdentity(agentFile)).toBe(replacedFileId);
    expect(lstatSync(agentDir).isDirectory()).toBe(true);
    expect(lstatSync(agentsDir).isDirectory()).toBe(true);
    expect(ledger(home).paths[agentFile]).toBeDefined();
  });

  // Case B: replacing agentDir itself while moving untouched agent.md inside removes only agent.md, keeps the replacement agentDir, and reports it.
  fixture((home, env) => {
    const agentsDir = join(home, '.gemini', 'config', 'agents');
    const agentDir = join(agentsDir, 'rh-advisor-0123456789ab');
    const agentFile = join(agentDir, 'agent.md');
    const agentBytes = Buffer.from('---\nname: rh-advisor-0123456789ab\n---\n', 'utf8');

    expect(runInstall({ target: 'antigravity', location: 'global' }).exitCode).toBe(0);
    openHostConfigGate({ env }).writePaths([{ path: agentFile, owner: 'core', entry: { type: 'file', bytes: agentBytes, mode: 0o600 } }]);
    const origDirId = observeEntryIdentity(agentDir);

    const replacementDir = join(home, 'replacement-agent-dir');
    mkdirSync(replacementDir);
    renameSync(agentFile, join(replacementDir, 'agent.md'));
    rmSync(agentDir, { recursive: true });
    renameSync(replacementDir, agentDir);
    const newDirId = observeEntryIdentity(agentDir);
    expect(newDirId).not.toBe(origDirId);

    const applied = runUserUninstall({ target: 'antigravity', env });
    expect(applied.exitCode, applied.lines.join('\n')).toBe(0);
    expect(existsSync(agentFile)).toBe(false);
    expect(lstatSync(agentDir).isDirectory()).toBe(true);
    expect(observeEntryIdentity(agentDir)).toBe(newDirId);
    expect(applied.items).toContainEqual(expect.objectContaining({ path: agentDir, action: 'kept' }));
  });
});

test.skipIf(process.platform === 'win32')('unreadable ~/.gemini (chmod u-x) does not block Codex-only uninstall preview or apply', () => {
  fixture((home, env) => {
    const geminiDir = join(home, '.gemini');
    mkdirSync(join(geminiDir, 'config'), { recursive: true });
    expect(runInstall({ target: 'codex', location: 'global' }).exitCode).toBe(0);

    chmodSync(geminiDir, 0o600);
    try {
      const cliDry = spawnSync(process.execPath, [CLI, 'uninstall', '--target', 'codex', '--dry-run'], { env, encoding: 'utf8' });
      expect(cliDry.status, cliDry.stdout + cliDry.stderr).toBe(0);

      const applied = runUserUninstall({ target: 'codex', env });
      expect(applied.exitCode, applied.lines.join('\n')).toBe(0);
    } finally {
      chmodSync(geminiDir, 0o700);
    }
  });
});

test('uninstall after rh update Waza retirement succeeds while leaving released user Waza skills and .skill-lock.json untouched', () => {
  fixture((home, env) => {
    const rule = join(home, '.codex', 'rules', 'anti-patterns.md');
    const stagedThink = join(home, '.agents', 'skills', 'think');
    const codexThink = join(home, '.codex', 'skills', 'think');
    const lockPath = join(home, '.agents', '.skill-lock.json');
    const src = join(home, 'waza-src', 'think');
    put(home, 'waza-src/think/SKILL.md', '# think\n');
    const gate = openHostConfigGate({ env });
    gate.writePaths([
      { path: rule, owner: 'core', entry: { type: 'file', bytes: Buffer.from('# anti\n') } },
      { path: stagedThink, owner: 'core', entry: { type: 'directory', source: src } },
      { path: codexThink, owner: 'core', entry: { type: 'symlink', target: stagedThink } },
    ]);
    put(home, '.agents/.skill-lock.json', `${JSON.stringify({ version: 3, skills: { 'user-skill': { source: 'user/repo' } } }, null, 2)}\n`);
    gate.delegate([{ path: lockPath, owner: 'core', selectors: ['skills.think'] }], () => {
      const data = JSON.parse(readFileSync(lockPath, 'utf8'));
      data.skills.think = { source: 'tw93/Waza' };
      writeFileSync(lockPath, `${JSON.stringify(data, null, 2)}\n`);
    });
    const lockBefore = readFileSync(lockPath);

    const tx = join(home, 'tx-waza-retire');
    mkdirSync(tx, { recursive: true });
    retireWazaHostSurfaces(env, tx, 'both');
    expect(existsSync(rule)).toBe(false);

    const uninstalled = runUserUninstall({ target: 'both', env });
    expect(uninstalled.exitCode, uninstalled.lines.join('\n')).toBe(0);
    expect(existsSync(join(stagedThink, 'SKILL.md'))).toBe(true);
    expect(readlinkSync(codexThink)).toBe(stagedThink);
    expect(readFileSync(lockPath)).toEqual(lockBefore);
  });
});
