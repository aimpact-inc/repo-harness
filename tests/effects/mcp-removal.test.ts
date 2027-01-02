import { expect,test } from 'bun:test';
import { mkdirSync,mkdtempSync,writeFileSync,readFileSync,rmSync,symlinkSync,statSync,readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeNativeMcp, McpRemovalRefusal, removeCodexMcpMember } from '../../src/effects/setup/mcp-removal';
import { readSetupNativeTools,readProjectToolDeclarations } from '../../src/effects/setup/native-tools';
import { mcpRemovalWriteRoute } from '../../src/effects/operator/mcp-removal-route';
const fake='SYNTHETIC_SECRET_NEVER_RETURN';
const claude=`{\r\n  "mcpServers": {\r\n    "codegraph": {"command": "fake-binary", "env": {"SECRET":"${fake}"}},\r\n    "other": {"url":"https://other.example.com/mcp", "headers":{"Authorization":"${fake}"}}\r\n  },\r\n  "projects": {"unrelated": {"mcpServers":{"codegraph":{"command":"other"}}}},\r\n  "numeric": 1.00\r\n}\r\n`;
const codex=`# unrelated header\r\n[features]\r\nfoo = true\r\n\r\n[mcp_servers.codegraph]\r\ncommand = 'fake-binary'\r\n[mcp_servers.codegraph.env]\r\nSECRET = '${fake}'\r\n# preserve next declaration comment\r\n[mcp_servers.other]\r\nurl = 'https://other.example.com/mcp'\r\nhttp_headers = { Authorization = '${fake}' }\r\n`;
function fixture() {
 const home=mkdtempSync(join(tmpdir(),'mcp-remove-'));
 const project=join(home,'project');
 mkdirSync(join(home,'.codex')); mkdirSync(join(project,'.codex'),{recursive:true});
 const globalClaude=join(home,'.claude.json'),globalCodex=join(home,'.codex','config.toml'),projectClaude=join(project,'.mcp.json'),projectCodex=join(project,'.codex','config.toml');
 for(const p of [globalClaude,projectClaude])writeFileSync(p,claude,{mode:0o600});
 for(const p of [globalCodex,projectCodex])writeFileSync(p,codex,{mode:0o600});
 return {home,project,globalClaude,globalCodex,projectClaude,projectCodex,env:{HOME:home},close:()=>rmSync(home,{force:true,recursive:true})};
}
test('global same-name Claude and Codex each remove only selected standard declaration with readback',()=>{
 const f=fixture();try {
  removeNativeMcp('claude','codegraph',f.env);
  const g=readSetupNativeTools(f.env);
  expect(g.claude_mcp?.map(r=>r.id)).toEqual(['other']); expect(g.codex_mcp?.map(r=>r.id)).toEqual(['codegraph','other']);
  expect(readFileSync(f.globalClaude,'utf8')).toEqual(claude.replace(`    "codegraph": {"command": "fake-binary", "env": {"SECRET":"${fake}"}},\r\n`,''));
  expect(readFileSync(f.globalCodex,'utf8')).toBe(codex);
  expect(readFileSync(f.projectClaude,'utf8')).toBe(claude);
  removeNativeMcp('codex','codegraph',f.env);
  expect(readSetupNativeTools(f.env).codex_mcp?.map(r=>r.id)).toEqual(['other']);
  expect(readFileSync(f.globalCodex,'utf8')).toEqual(codex.replace(`[mcp_servers.codegraph]\r\ncommand = 'fake-binary'\r\n[mcp_servers.codegraph.env]\r\nSECRET = '${fake}'\r\n`,''));
  expect(readFileSync(f.projectCodex,'utf8')).toBe(codex);
  if(process.platform!=='win32')expect(statSync(f.globalCodex).mode & 0o777).toBe(0o600);
  expect(readdirSync(join(f.home,'.codex'))).toEqual(['config.toml']);
 }finally{f.close();}
});
test('project entries are separate shared declarations and never remove global entries',()=>{
 const f=fixture();try {
  removeNativeMcp('claude','codegraph',f.env,f.project); removeNativeMcp('codex','codegraph',f.env,f.project);
  const p=readProjectToolDeclarations(f.project);
  expect(p.claude_mcp?.map(r=>r.id)).toEqual(['other']);expect(p.codex_mcp?.map(r=>r.id)).toEqual(['other']);
  expect(readFileSync(f.globalClaude,'utf8')).toBe(claude);expect(readFileSync(f.globalCodex,'utf8')).toBe(codex);
 }finally{f.close();}
});
test('custom profiles, missing entries, duplicated names, links and unsupported inline TOML do not write',()=>{
 const f=fixture();try {
  expect(()=>removeNativeMcp('claude','codegraph',{...f.env,CLAUDE_CONFIG_DIR:'/unread'})).toThrow(McpRemovalRefusal);
  expect(()=>removeNativeMcp('codex','codegraph',{...f.env,CODEX_HOME:'/unread'})).toThrow(McpRemovalRefusal);
  expect(()=>removeNativeMcp('claude','missing',f.env)).toThrow(McpRemovalRefusal);
  expect(readFileSync(f.globalClaude,'utf8')).toBe(claude);
  const duplicate='{"mcpServers":{"codegraph":{},"codegraph":{}}}';writeFileSync(f.globalClaude,duplicate);
  expect(()=>removeNativeMcp('claude','codegraph',f.env)).toThrow(McpRemovalRefusal);expect(readFileSync(f.globalClaude,'utf8')).toBe(duplicate);
  const inline='mcp_servers = {codegraph = {command="x"},other={command="y"}}\n';writeFileSync(f.globalCodex,inline);
  expect(()=>removeNativeMcp('codex','codegraph',f.env)).toThrow(McpRemovalRefusal);expect(readFileSync(f.globalCodex,'utf8')).toBe(inline);
  if(process.platform!=='win32') { rmSync(f.projectClaude);symlinkSync(f.globalClaude,f.projectClaude);expect(()=>removeNativeMcp('claude','codegraph',f.env,f.project)).toThrow(McpRemovalRefusal);expect(readFileSync(f.globalClaude,'utf8')).toBe(duplicate); }
 }finally{f.close();}
});
test('last TOML member removes implicit table, keeps unrelated comments; ambiguous text is refused',()=>{
 expect(removeCodexMcpMember("# keep\n[mcp_servers.\"codegraph\"] # target\ncommand='x'\n# another comment\n",'codegraph')).toBe('# keep\n# another comment\n');
 expect(()=>removeCodexMcpMember("value = '''\n[mcp_servers.codegraph]\ncommand='not config'\n'''\n[mcp_servers.codegraph]\ncommand='real'\n",'codegraph')).toThrow();
});
test('route accepts only exact closed target and returns sanitized confirmed result',async()=>{
 const f=fixture();try { let refresh=0;const route=mcpRemovalWriteRoute(f.env,()=>refresh++);
  expect(()=>route.decode({provider:'claude',id:'codegraph',repository_id:null,path:f.globalClaude},[])).toThrow();
  expect(()=>route.decode({provider:'pi',id:'codegraph',repository_id:null},[])).toThrow();
  expect(()=>route.decode({provider:'claude',id:'../x',repository_id:null},[])).toThrow();
  const result=await route.decode({provider:'claude',id:'codegraph',repository_id:null},[]).execute('fixture');
  expect(result).toEqual({status:200,body:{provider:'claude',id:'codegraph',repository_id:null,removed:true}});expect(refresh).toBe(1);
  await expect(route.decode({provider:'claude',id:'codegraph',repository_id:null},[]).execute('fixture2')).rejects.toMatchObject({code:'mcp_remove_refused'});
 }finally{f.close();}
});

test('actual native-only HTTP route refuses missing token and records a confirmed removal once',async()=>{
 const f=fixture();const env={...f.env,REPO_HARNESS_HOME:join(f.home,'.rh')};
 const {activateFreshAuditFixture}=await import('../helpers/read-operator-audit');
 const {startOperatorServer}=await import('../../src/effects/operator/server');
 activateFreshAuditFixture(env);
 const server=await startOperatorServer({port:0,env});
 try {
  const request={request_id:'12345678-1234-4234-8234-123456789abc',provider:'claude',id:'codegraph',repository_id:null};
  const url=server.url+'/api/v1/tools/mcp/remove';
  const post=(token?:string)=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json',...(token?{'X-Repo-Harness-Write-Token':token}:{})},body:JSON.stringify(request)});
  expect((await post()).status).toBe(403);expect(readFileSync(f.globalClaude,'utf8')).toBe(claude);
  const accepted=await post(server.write_token);expect(accepted.status).toBe(200);
  const json=await accepted.json();expect(json).toEqual({provider:'claude',id:'codegraph',repository_id:null,removed:true});
  const replay=await post(server.write_token);expect(replay.status).toBe(200);expect(await replay.json()).toEqual(json);
  expect(readSetupNativeTools(f.env).claude_mcp?.map(r=>r.id)).toEqual(['other']);
  expect(readFileSync(f.globalCodex,'utf8')).toBe(codex);
 }finally{await server.close();f.close();}
});
