import { expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeProjectTools, projectToolsPath } from '../../src/core/setup/project-tools';
import { readProjectToolDeclarations } from '../../src/effects/setup/native-tools';
import { createProjectToolsRead } from '../../src/effects/operator/project-tools-route';
import { repoHarnessRepoIdFor } from '../../src/effects/repo-registry';
import { registeredReposFixture, writeRegistry } from '../helpers/registered-repos';

const secret = 'ghp_FAKEFAKEFAKEFAKEFAKEFAKE0123';
const privatePath = '/private/fixture/plugin';
const setup = (repo: string, name: string) => {
  const skill = join(repo,'.claude','skills',name);
  mkdirSync(skill,{recursive:true});
  writeFileSync(join(skill,'SKILL.md'), `---\nname: ${secret}\n---\n${privatePath}`);
};
function readRoute(env: NodeJS.ProcessEnv, path: string, headOnly = false) {
  let status = 0, text = '';
  const response = { writeHead(code:number) { status = code; }, end(body?:string) { text = body ?? ''; } } as unknown as ServerResponse;
  const request = { method: headOnly ? 'HEAD' : 'GET', url: path } as IncomingMessage;
  expect(createProjectToolsRead(env)({request,response,url:new URL(path,'http://127.0.0.1'),headOnly})).toBe(true);
  return { status, text };
}

test('registered project declarations are isolated and omit skill content, MCP credential and path fields', () => {
  const root = mkdtempSync(join(tmpdir(),'rh-project-tools-'));
  try {
    const f = registeredReposFixture(root), a = join(root,'a'), b = join(root,'b'), c = join(root,'unregistered');
    setup(a,'alpha'); setup(b,'beta'); setup(c,'never-read');
    writeRegistry(f,[a,b]);
    const text = JSON.stringify({mcpServers:{alpha:{type:'stdio',command:privatePath,args:[secret],env:{TOKEN:secret}},docs:{type:'http',url:`https://docs.example.com/mcp?api=${secret}`,headers:{Authorization:secret}},private:{type:'sse',url:`https://user:${secret}@private.example.com/mcp`}}});
    writeFileSync(join(a,'.mcp.json'),text); writeFileSync(join(b,'.mcp.json'),'{}');
    const ar = readRoute(f.env,projectToolsPath(repoHarnessRepoIdFor(a)));
    const br = readRoute(f.env,projectToolsPath(repoHarnessRepoIdFor(b)));
    expect(ar.status).toBe(200); expect(br.status).toBe(200);
    expect(decodeProjectTools(JSON.parse(ar.text))).toEqual({protocol:1,kind:'project_tool_declarations',repository_id:repoHarnessRepoIdFor(a),claude_plugin_declarations:null,codex_plugin_declarations:null,claude_skill_folders:['alpha'],claude_mcp:[{id:'alpha',hostname:null},{id:'docs',hostname:'docs.example.com'},{id:'private',hostname:null}],agent_skill_folders:null,codex_mcp:null,pi_skill_folders:null,pi_mcp:null,antigravity_mcp:null});
    expect(decodeProjectTools(JSON.parse(br.text))).toMatchObject({repository_id:repoHarnessRepoIdFor(b),claude_plugin_declarations:null,codex_plugin_declarations:null,claude_skill_folders:['beta'],claude_mcp:[]});
    for (const forbidden of [secret,privatePath,root,'private.example.com','Authorization','/mcp?']) expect(ar.text).not.toContain(forbidden);
    expect(readFileSync(join(a,'.mcp.json'),'utf8')).toBe(text);
    expect(readRoute(f.env,projectToolsPath(repoHarnessRepoIdFor(c))).status).toBe(404);
    expect(readRoute(f.env,projectToolsPath(repoHarnessRepoIdFor(a))+'?path=other').status).toBe(400);
    expect(readRoute(f.env,projectToolsPath(repoHarnessRepoIdFor(a)),true)).toEqual({status:200,text:''});
    writeFileSync(f.registry,'{'); expect(readRoute(f.env,projectToolsPath(repoHarnessRepoIdFor(a))).status).toBe(503);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('missing, malformed, ambiguous or oversize sources remain independently unknown; valid empty differs', () => {
  const root = mkdtempSync(join(tmpdir(),'rh-project-tools-'));
  try {
    expect(readProjectToolDeclarations(root)).toEqual({claude_plugin_declarations:null,codex_plugin_declarations:null,claude_skill_folders:null,claude_mcp:null,agent_skill_folders:null,codex_mcp:null,pi_skill_folders:null,pi_mcp:null,antigravity_mcp:null});
    mkdirSync(join(root,'.claude','skills'),{recursive:true}); writeFileSync(join(root,'.mcp.json'),'{}');
    expect(readProjectToolDeclarations(root)).toEqual({claude_plugin_declarations:null,codex_plugin_declarations:null,claude_skill_folders:[],claude_mcp:[],agent_skill_folders:null,codex_mcp:null,pi_skill_folders:null,pi_mcp:null,antigravity_mcp:null});
    for (const invalid of ['{"mcpServers":{},"mcpServers":{}}', JSON.stringify({mcpServers:{a:{type:'stdio',url:'https://example.com'}}}),JSON.stringify({mcpServers:{a:{command:'echo',url:'https://example.com'}}}),JSON.stringify({mcpServers:{[secret]:{command:'echo'}}}),JSON.stringify({mcpServers:{a:{url:'https://example.com',headers:{Authorization:false}}}})]) {
      writeFileSync(join(root,'.mcp.json'),invalid);
      expect(readProjectToolDeclarations(root)).toEqual({claude_plugin_declarations:null,codex_plugin_declarations:null,claude_skill_folders:[],claude_mcp:null,agent_skill_folders:null,codex_mcp:null,pi_skill_folders:null,pi_mcp:null,antigravity_mcp:null});
    }
    writeFileSync(join(root,'.mcp.json'),Buffer.alloc(1024*1024+1,32)); expect(readProjectToolDeclarations(root).claude_mcp).toBeNull();
    setup(root,secret); expect(readProjectToolDeclarations(root).claude_skill_folders).toBeNull();
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test.skipIf(process.platform==='win32')('links in either project source are unknown, not traversed', () => {
  const root=mkdtempSync(join(tmpdir(),'rh-project-tools-'));
  try {
    const repo=join(root,'repo'), other=join(root,'outside');
    setup(other,'foreign'); mkdirSync(repo); writeFileSync(join(other,'.mcp.json'),'{}');
    symlinkSync(join(other,'.claude'),join(repo,'.claude'),'dir'); symlinkSync(join(other,'.mcp.json'),join(repo,'.mcp.json'));
    expect(readProjectToolDeclarations(repo)).toEqual({claude_plugin_declarations:null,codex_plugin_declarations:null,claude_skill_folders:null,claude_mcp:null,agent_skill_folders:null,codex_mcp:null,pi_skill_folders:null,pi_mcp:null,antigravity_mcp:null});
    rmSync(join(repo,'.claude')); mkdirSync(join(repo,'.claude','skills'),{recursive:true});
    symlinkSync(join(other,'.claude','skills','foreign'),join(repo,'.claude','skills','foreign'),'dir');
    expect(readProjectToolDeclarations(repo).claude_skill_folders).toBeNull();
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('Claude interpolated endpoints are declarations without resolved or inferred private hostnames', () => {
  const root=mkdtempSync(join(tmpdir(),'rh-project-tools-template-'));
  try {
    const write=(mcpServers:unknown)=>writeFileSync(join(root,'.mcp.json'),JSON.stringify({mcpServers}));
    write({literal:{url:'https://docs.example.com/mcp'}, env:{url:'${MCP_URL}'}, defaulted:{url:'${MCP_URL:-https://private-default.example.com/mcp}'}, path:{url:'https://literal.example.com/${TOKEN}'}, stdio:{command:'${COMMAND}',env:{TOKEN:'${TOKEN}'}}});
    const rows=readProjectToolDeclarations(root).claude_mcp;
    expect(rows).toEqual([{id:'defaulted',hostname:null},{id:'env',hostname:null},{id:'literal',hostname:'docs.example.com'},{id:'path',hostname:null},{id:'stdio',hostname:null}]);
    const json=JSON.stringify(rows); for(const privateValue of ['MCP_URL','private-default','literal.example','TOKEN','COMMAND'])expect(json).not.toContain(privateValue);
    for(const url of ['not-a-url','${}','${BROKEN','${X}/\u007f','https://example.com/${}']){
      write({valid:{url:'https://docs.example.com/mcp'},bad:{url}});
      expect(readProjectToolDeclarations(root).claude_mcp).toBeNull();
    }
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('closed public decoder refuses private fields, URLs, unsafe names and duplicate identities', () => {
  const valid = {protocol:1 as const,kind:'project_tool_declarations' as const,repository_id:'repo_fixture',claude_plugin_declarations:null,codex_plugin_declarations:null,claude_skill_folders:['skill'],claude_mcp:[{id:'doc',hostname:'docs.example.com'}],agent_skill_folders:null,codex_mcp:null,pi_skill_folders:null,pi_mcp:null,antigravity_mcp:null};
  expect(decodeProjectTools(valid)).toEqual(valid);
  for (const invalid of [{...valid,root:privatePath},{...valid,claude_plugin_declarations:null,codex_plugin_declarations:null,claude_skill_folders:[secret]},{...valid,claude_plugin_declarations:null,codex_plugin_declarations:null,claude_skill_folders:['skill','skill']},{...valid,claude_mcp:[{id:'doc',hostname:'https://docs.example.com/mcp'}]},{...valid,claude_mcp:[{id:'doc',hostname:null,headers:{Authorization:secret}}]},{...valid,agent_skill_folders:[secret]},{...valid,agent_skill_folders:['same','same']},{...valid,codex_mcp:[{id:'doc',hostname:'https://codex.example.com/mcp'}]},{...valid,codex_mcp:[{id:'doc',hostname:null,headers:{Authorization:secret}}]}]) expect(()=>decodeProjectTools(invalid)).toThrow();
});


test.skipIf(process.platform==='win32')('detected replacement of a skill source while enumerating cannot publish folder names', () => {
  const root = mkdtempSync(join(tmpdir(),'rh-project-tools-drift-'));
  const openDirectory = fs.opendirSync;
  try {
    const repo = join(root,'repo'), replacement = join(root,'replacement');
    setup(repo,'alpha'); setup(replacement,'alpha');
    writeFileSync(join(repo,'.mcp.json'),'{}');
    const skills = join(repo,'.claude','skills');
    let replaced = false;
    using mock = spyOn(fs,'opendirSync').mockImplementation((path,options) => {
      const directory = openDirectory(path,options);
      if (path === skills && !replaced) {
        replaced = true;
        renameSync(skills,join(root,'retired-skills'));
        renameSync(join(replacement,'.claude','skills'),skills);
      }
      return directory;
    });
    expect(readProjectToolDeclarations(repo)).toEqual({claude_plugin_declarations:null,codex_plugin_declarations:null,claude_skill_folders:null,claude_mcp:[],agent_skill_folders:null,codex_mcp:null,pi_skill_folders:null,pi_mcp:null,antigravity_mcp:null});
    expect(replaced).toBe(true);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test.skipIf(process.platform==='win32')('detected project root replacement during MCP read cannot publish either project observation', () => {
  const root = mkdtempSync(join(tmpdir(),'rh-project-tools-drift-'));
  const openFile = fs.openSync;
  try {
    const repo = join(root,'repo'), replacement = join(root,'replacement');
    setup(repo,'alpha'); setup(replacement,'beta');
    writeFileSync(join(repo,'.mcp.json'),'{}');
    writeFileSync(join(replacement,'.mcp.json'),JSON.stringify({mcpServers:{foreign:{url:'https://foreign.example.com'}}}));
    let replaced = false;
    using mock = spyOn(fs,'openSync').mockImplementation((path,flags,mode) => {
      if (path === join(repo,'.mcp.json') && !replaced) {
        replaced = true;
        renameSync(repo,join(root,'retired-repo'));
        renameSync(replacement,repo);
      }
      return openFile(path,flags,mode);
    });
    expect(readProjectToolDeclarations(repo)).toEqual({claude_plugin_declarations:null,codex_plugin_declarations:null,claude_skill_folders:null,claude_mcp:null,agent_skill_folders:null,codex_mcp:null,pi_skill_folders:null,pi_mcp:null,antigravity_mcp:null});
    expect(replaced).toBe(true);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

const setupCodexSkill = (repo:string, name:string) => {
  const folder = join(repo,'.agents','skills',name);
  mkdirSync(folder,{recursive:true});
  writeFileSync(join(folder,'SKILL.md'),`---\nname: ${secret}\n---\n${privatePath}`);
};

test('Codex project declaration sources use only .agents/skills and .codex/config.toml, scoped by registration', () => {
  const root = mkdtempSync(join(tmpdir(),'rh-project-codex-tools-'));
  try {
    const f = registeredReposFixture(root), a = join(root,'a'), b = join(root,'b');
    setupCodexSkill(a,'codex-a'); mkdirSync(join(b,'.agents','skills'),{recursive:true});
    // A different folder under .codex is not the pinned project skill root.
    mkdirSync(join(a,'.codex','skills','wrong-root'),{recursive:true}); writeFileSync(join(a,'.codex','skills','wrong-root','SKILL.md'),secret);
    mkdirSync(join(b,'.codex')); writeRegistry(f,[a,b]);
    const config = `[mcp_servers.alpha]\ncommand = "${privatePath}"\nargs = ["${secret}"]\n[mcp_servers.docs]\nurl = "https://codex.example.com/mcp?key=${secret}"\nhttp_headers = {Authorization = "${secret}"}\nenabled = false\n[mcp_servers.private]\nurl = "https://user:${secret}@private.example.com/mcp"\n`;
    writeFileSync(join(a,'.codex','config.toml'),config); writeFileSync(join(b,'.codex','config.toml'),'[mcp_servers]\n');
    const ar = readRoute(f.env,projectToolsPath(repoHarnessRepoIdFor(a))), br = readRoute(f.env,projectToolsPath(repoHarnessRepoIdFor(b)));
    expect(ar.status).toBe(200); expect(br.status).toBe(200);
    expect(decodeProjectTools(JSON.parse(ar.text))).toMatchObject({repository_id:repoHarnessRepoIdFor(a),claude_plugin_declarations:null,codex_plugin_declarations:[],claude_skill_folders:null,claude_mcp:null,agent_skill_folders:['codex-a'],codex_mcp:[{id:'alpha',hostname:null},{id:'docs',hostname:'codex.example.com'},{id:'private',hostname:null}]});
    expect(decodeProjectTools(JSON.parse(br.text))).toMatchObject({repository_id:repoHarnessRepoIdFor(b),agent_skill_folders:[],codex_mcp:[]});
    for(const forbidden of [secret,privatePath,root,'private.example.com','Authorization','/mcp?','wrong-root']) expect(ar.text).not.toContain(forbidden);
    expect(readFileSync(join(a,'.codex','config.toml'),'utf8')).toBe(config);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('missing, malformed, duplicate or oversize Codex source stays unknown independently of Claude', () => {
  const root = mkdtempSync(join(tmpdir(),'rh-project-codex-tools-'));
  try {
    setup(root,'claude-skill'); writeFileSync(join(root,'.mcp.json'),'{}');
    expect(readProjectToolDeclarations(root)).toMatchObject({claude_plugin_declarations:null,codex_plugin_declarations:null,claude_skill_folders:['claude-skill'],claude_mcp:[],agent_skill_folders:null,codex_mcp:null,pi_skill_folders:null,pi_mcp:null,antigravity_mcp:null});
    mkdirSync(join(root,'.codex')); mkdirSync(join(root,'.agents','skills'),{recursive:true});
    for(const invalid of ['[mcp_servers.a]\ncommand = "fixture"\nurl = "https://example.com"', '[mcp_servers.a]\ncommand = "x"\n[mcp_servers.a]\ncommand = "y"','[mcp_servers.a]\nurl = "not-a-url"', `[mcp_servers."${secret}"]\ncommand = "fixture"`]) {
      writeFileSync(join(root,'.codex','config.toml'),invalid);
      expect(readProjectToolDeclarations(root)).toMatchObject({claude_plugin_declarations:null,claude_skill_folders:['claude-skill'],claude_mcp:[],agent_skill_folders:[],codex_mcp:null,pi_skill_folders:null,pi_mcp:null,antigravity_mcp:null});
    }
    writeFileSync(join(root,'.codex','config.toml'),Buffer.alloc(1024*1024+1,32)); expect(readProjectToolDeclarations(root).codex_mcp).toBeNull();
    setupCodexSkill(root,secret); expect(readProjectToolDeclarations(root).agent_skill_folders).toBeNull();
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test.skipIf(process.platform==='win32')('Codex source links and detected .codex identity drift remain unknown', () => {
  const root = mkdtempSync(join(tmpdir(),'rh-project-codex-tools-drift-'));
  const openFile = fs.openSync;
  try {
    const repo=join(root,'repo'), other=join(root,'other'), replacement=join(root,'replacement');
    setupCodexSkill(repo,'valid'); setupCodexSkill(other,'outside'); mkdirSync(join(other,'.codex')); mkdirSync(join(replacement,'.codex'),{recursive:true});
    writeFileSync(join(other,'.codex','config.toml'),'{}'); writeFileSync(join(replacement,'.codex','config.toml'),'[mcp_servers.foreign]\nurl="https://foreign.example.com"');
    symlinkSync(join(other,'.codex'),join(repo,'.codex'),'dir');
    expect(readProjectToolDeclarations(repo)).toMatchObject({agent_skill_folders:['valid'],codex_mcp:null,pi_skill_folders:null,pi_mcp:null,antigravity_mcp:null});
    rmSync(join(repo,'.codex')); mkdirSync(join(repo,'.codex')); writeFileSync(join(repo,'.codex','config.toml'),'[mcp_servers]');
    symlinkSync(join(other,'.agents','skills','outside'),join(repo,'.agents','skills','outside'),'dir');
    expect(readProjectToolDeclarations(repo)).toMatchObject({agent_skill_folders:null,codex_mcp:[]});
    let replaced = false;
    using mock = spyOn(fs,'openSync').mockImplementation((path,flags,mode) => {
      if(path === join(repo,'.codex','config.toml') && !replaced) {
        replaced = true;
        renameSync(join(repo,'.codex'),join(root,'retired-codex'));
        renameSync(join(replacement,'.codex'),join(repo,'.codex'));
      }
      return openFile(path,flags,mode);
    });
    expect(readProjectToolDeclarations(repo).codex_mcp).toBeNull(); expect(replaced).toBe(true);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

function setupPiSkill(repo:string,name:string) {
  const folder = join(repo,'.pi','skills',name);
  mkdirSync(folder,{recursive:true}); writeFileSync(join(folder,'SKILL.md'),secret);
}
function piConfig(repo:string, servers:Record<string,unknown>) {
  mkdirSync(join(repo,'.pi'),{recursive:true}); writeFileSync(join(repo,'.pi','mcp.json'),JSON.stringify({mcpServers:servers}));
}
function agyConfig(repo:string, servers:Record<string,unknown>) {
  mkdirSync(join(repo,'.agents'),{recursive:true}); writeFileSync(join(repo,'.agents','mcp_config.json'),JSON.stringify({mcpServers:servers}));
}

test('Pi definitions and user-level overrides stay distinct, AGY metadata shares one .agents skill observation', () => {
  const root = mkdtempSync(join(tmpdir(),'rh-project-pi-agy-'));
  const openDirectory = fs.opendirSync, openFile = fs.openSync;
  try {
    const f = registeredReposFixture(root), a = join(root,'a'), b = join(root,'b');
    setupPiSkill(a,'pi-only'); setupCodexSkill(a,'shared-agent');
    piConfig(a,{base:{enabled:false,exposure:'codemode-deferred',toolExposure:{'*':'hidden'}},local:{command:privatePath,args:[secret],env:{TOKEN:secret}},remote:{url:`https://pi-project.example.com/hidden?token=${secret}`,headers:{Authorization:secret}}});
    agyConfig(a,{local:{command:privatePath,args:[secret],env:{TOKEN:secret}},remote:{serverUrl:`https://agy-project.example.com/hidden?token=${secret}`,headers:{Authorization:secret}}});
    mkdirSync(join(b,'.pi','skills'),{recursive:true}); mkdirSync(join(b,'.agents','skills'),{recursive:true}); piConfig(b,{}); agyConfig(b,{});
    writeRegistry(f,[a,b]);
    // Even an existing user-level definition cannot be read to supply an override's base/host.
    const global = join(f.env.HOME!,'.pi','agent','mcp.json'); mkdirSync(join(f.env.HOME!,'.pi','agent'),{recursive:true});
    writeFileSync(global,JSON.stringify({mcpServers:{base:{url:'https://never-read.example.com',headers:{Authorization:secret}}}}));
    let sharedScans = 0, userReads = 0;
    using directories = spyOn(fs,'opendirSync').mockImplementation((path,options)=>{
      if(path === join(a,'.agents','skills')) sharedScans++;
      return openDirectory(path,options);
    });
    using files = spyOn(fs,'openSync').mockImplementation((path,flags,mode)=>{
      if(path === global) userReads++;
      return openFile(path,flags,mode);
    });
    const ar=readRoute(f.env,projectToolsPath(repoHarnessRepoIdFor(a))), br=readRoute(f.env,projectToolsPath(repoHarnessRepoIdFor(b)));
    expect(ar.status).toBe(200); expect(br.status).toBe(200);
    expect(decodeProjectTools(JSON.parse(ar.text))).toMatchObject({agent_skill_folders:['shared-agent'],pi_skill_folders:['pi-only'],pi_mcp:[{id:'base',kind:'override',hostname:null},{id:'local',kind:'definition',hostname:null},{id:'remote',kind:'definition',hostname:'pi-project.example.com'}],antigravity_mcp:[{id:'local',hostname:null},{id:'remote',hostname:'agy-project.example.com'}]});
    expect(decodeProjectTools(JSON.parse(br.text))).toMatchObject({agent_skill_folders:[],pi_skill_folders:[],pi_mcp:[],antigravity_mcp:[]});
    expect(sharedScans).toBe(1); expect(userReads).toBe(0);
    for(const forbidden of [secret,privatePath,root,'never-read.example.com','Authorization','/hidden?','toolExposure']) expect(ar.text).not.toContain(forbidden);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('Pi invalid override, namespace collision or project auth and malformed AGY config remain independently unknown', () => {
  const root=mkdtempSync(join(tmpdir(),'rh-project-pi-agy-'));
  try {
    agyConfig(root,{});
    for (const invalid of [{base:{enabled:'no'}},{base:{exposure:'made-up'}},{base:{toolExposure:{'*':true}}},{base:{env:{KEY:secret}}},{base:{type:'http'}},{'a-b':{enabled:false},a_b:{command:'fixture'}},{server:{url:'https://example.com/mcp',auth:{provider:'fixture'}}}]) {
      piConfig(root,invalid); expect(readProjectToolDeclarations(root)).toMatchObject({pi_mcp:null,antigravity_mcp:[]});
    }
    piConfig(root,{base:{enabled:false}});
    for (const invalid of [{a:{serverUrl:'https://example.com',url:'https://other.example.com'}},{a:{command:'fixture',serverUrl:'https://example.com'}},{a:{serverUrl:'https://example.com',headers:{Authorization:false}}},{[secret]:{command:'fixture'}}]) {
      agyConfig(root,invalid); expect(readProjectToolDeclarations(root)).toMatchObject({pi_mcp:[{id:'base',kind:'override',hostname:null}],antigravity_mcp:null});
    }
    writeFileSync(join(root,'.pi','mcp.json'),' {"mcpServers":{},"mcpServers":{}} '); expect(readProjectToolDeclarations(root).pi_mcp).toBeNull();
    writeFileSync(join(root,'.agents','mcp_config.json'),Buffer.alloc(1024*1024+1,32)); expect(readProjectToolDeclarations(root).antigravity_mcp).toBeNull();
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test.skipIf(process.platform==='win32')('Pi and AGY standard project readers reject linked source and detected directory drift', () => {
  const root=mkdtempSync(join(tmpdir(),'rh-project-pi-agy-drift-'));
  const openFile=fs.openSync;
  try {
    const repo=join(root,'repo'), other=join(root,'other'), replacement=join(root,'replacement');
    setupPiSkill(other,'foreign'); piConfig(other,{foreign:{url:'https://foreign.example.com'}}); mkdirSync(repo);
    symlinkSync(join(other,'.pi'),join(repo,'.pi'),'dir');
    expect(readProjectToolDeclarations(repo)).toMatchObject({pi_skill_folders:null,pi_mcp:null});
    rmSync(join(repo,'.pi')); setupPiSkill(repo,'pi-skill'); piConfig(repo,{}); agyConfig(repo,{}); agyConfig(replacement,{foreign:{url:'https://foreign.example.com'}});
    symlinkSync(join(other,'.pi','skills'),join(repo,'.agents','skills'),'dir');
    expect(readProjectToolDeclarations(repo)).toMatchObject({agent_skill_folders:null,pi_mcp:[],antigravity_mcp:[]});
    let replaced=false;
    using mock = spyOn(fs,'openSync').mockImplementation((path,flags,mode)=>{
      if(path === join(repo,'.agents','mcp_config.json') && !replaced) {
        replaced=true; renameSync(join(repo,'.agents'),join(root,'retired-agents')); renameSync(join(replacement,'.agents'),join(repo,'.agents'));
      }
      return openFile(path,flags,mode);
    });
    expect(readProjectToolDeclarations(repo)).toMatchObject({pi_skill_folders:['pi-skill'],pi_mcp:[],agent_skill_folders:null,antigravity_mcp:null}); expect(replaced).toBe(true);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('Pi override public projection cannot claim an endpoint, namespace collision, private fields or unrecognized kind',()=>{
  const valid={protocol:1 as const,kind:'project_tool_declarations' as const,repository_id:'repo_fixture',claude_plugin_declarations:null,codex_plugin_declarations:null,claude_skill_folders:null,claude_mcp:null,agent_skill_folders:null,codex_mcp:null,pi_skill_folders:null,pi_mcp:[{id:'base',kind:'override' as const,hostname:null}],antigravity_mcp:null};
  expect(decodeProjectTools(valid)).toEqual(valid);
  for(const malformed of [[{id:'base',kind:'override',hostname:'example.com'}],[{id:'base',kind:'mystery',hostname:null}],[{id:'base',kind:'override',hostname:null,enabled:false}],[{id:'a-b',kind:'override',hostname:null},{id:'a_b',kind:'definition',hostname:null}],[{id:'base',kind:'definition',hostname:'https://example.com'}]]) expect(()=>decodeProjectTools({...valid,pi_mcp:malformed})).toThrow();
});

function projectPluginSettings(repo:string, plugins:Record<string,unknown>) {
  mkdirSync(join(repo,'.claude'),{recursive:true});
  writeFileSync(join(repo,'.claude','settings.json'),JSON.stringify({enabledPlugins:plugins, env:{TOKEN:secret}, extraKnownMarketplaces:{fixture:{source:{source:'directory',path:privatePath}}}}));
}

test('only shared project plugin declarations are shown: configured booleans, never local/user settings or install metadata',()=>{
  const root=mkdtempSync(join(tmpdir(),'rh-project-plugin-settings-'));
  const openFile=fs.openSync;
  try {
    const f=registeredReposFixture(root), a=join(root,'a'), b=join(root,'b');
    projectPluginSettings(a,{'on@fixture-market':true,'off@fixture-market':false}); projectPluginSettings(b,{}); writeRegistry(f,[a,b]);
    const local=join(a,'.claude','settings.local.json'), user=join(f.env.HOME! ,'.claude','settings.json'), account=join(f.env.HOME!,'.claude.json'), registry=join(f.env.HOME!,'.claude','plugins','installed_plugins.json');
    mkdirSync(join(f.env.HOME!,'.claude','plugins'),{recursive:true});
    for(const file of [local,user,account,registry])writeFileSync(file,JSON.stringify({enabledPlugins:{'never-read@fixture-market':true},secret,installPath:privatePath}));
    const neverRead=new Set([local,user,account,registry]); let outOfScopeReads=0;
    using mock=spyOn(fs,'openSync').mockImplementation((path,flags,mode)=>{
      if(typeof path==='string'&&neverRead.has(path))outOfScopeReads++;
      return openFile(path,flags,mode);
    });
    const aText=readRoute(f.env,projectToolsPath(repoHarnessRepoIdFor(a))).text;
    const bText=readRoute(f.env,projectToolsPath(repoHarnessRepoIdFor(b))).text;
    expect(decodeProjectTools(JSON.parse(aText)).claude_plugin_declarations).toEqual([{id:'off@fixture-market',enabled:false},{id:'on@fixture-market',enabled:true}]);
    expect(decodeProjectTools(JSON.parse(bText)).claude_plugin_declarations).toEqual([]);
    expect(outOfScopeReads).toBe(0);
    for(const forbidden of [secret,privatePath,root,'never-read@fixture-market','installPath','extraKnownMarketplaces','TOKEN'])expect(aText).not.toContain(forbidden);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('shared project plugin setting is independently unknown for missing, malformed, unsafe, duplicate or oversized sources',()=>{
  const root=mkdtempSync(join(tmpdir(),'rh-project-plugin-settings-'));
  try {
    setup(root,'valid-skill'); writeFileSync(join(root,'.mcp.json'),'{}');
    expect(readProjectToolDeclarations(root)).toMatchObject({claude_plugin_declarations:null,codex_plugin_declarations:null,claude_skill_folders:['valid-skill'],claude_mcp:[]});
    const file=join(root,'.claude','settings.json'); writeFileSync(file,'{}');
    expect(readProjectToolDeclarations(root).claude_plugin_declarations).toEqual([]);
    for(const malformed of ['{"enabledPlugins":{},"enabledPlugins":{}}','{"enabledPlugins":{"p@m":true,"p@m":false}}','{"enabledPlugins":{"p@m":"true"}}','{"enabledPlugins":["p@m"]}',JSON.stringify({enabledPlugins:{[secret+'@market']:true}}),'//invalid\n{}','{"enabledPlugins":{"p@m":true,}}']) {
      writeFileSync(file,malformed); expect(readProjectToolDeclarations(root)).toMatchObject({claude_plugin_declarations:null,codex_plugin_declarations:null,claude_skill_folders:['valid-skill'],claude_mcp:[]});
    }
    writeFileSync(file,Buffer.alloc(1024*1024+1,32)); expect(readProjectToolDeclarations(root).claude_plugin_declarations).toBeNull();
  }finally{rmSync(root,{recursive:true,force:true});}
});

test.skipIf(process.platform==='win32')('shared plugin settings links and detected .claude directory replacement cannot publish a declaration',()=>{
  const root=mkdtempSync(join(tmpdir(),'rh-project-plugin-drift-'));
  const openFile=fs.openSync;
  try {
    const repo=join(root,'repo'), other=join(root,'other'), replacement=join(root,'replacement');
    setup(repo,'skill'); projectPluginSettings(other,{'outside@market':true}); projectPluginSettings(replacement,{'foreign@market':true}); writeFileSync(join(repo,'.mcp.json'),'{}');
    const settings=join(repo,'.claude','settings.json'); symlinkSync(join(other,'.claude','settings.json'),settings);
    expect(readProjectToolDeclarations(repo)).toMatchObject({claude_plugin_declarations:null,codex_plugin_declarations:null,claude_skill_folders:['skill'],claude_mcp:[]});
    rmSync(settings); projectPluginSettings(repo,{'before@market':true});
    let replaced=false;
    using mock=spyOn(fs,'openSync').mockImplementation((path,flags,mode)=>{
      if(path===settings&&!replaced){replaced=true;renameSync(join(repo,'.claude'),join(root,'retired-claude'));renameSync(join(replacement,'.claude'),join(repo,'.claude'));}
      return openFile(path,flags,mode);
    });
    expect(readProjectToolDeclarations(repo)).toMatchObject({claude_plugin_declarations:null,codex_plugin_declarations:null,claude_skill_folders:null,claude_mcp:[]}); expect(replaced).toBe(true);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('plugin declaration DTO is closed to safe IDs and booleans; no installed, version or raw path fields',()=>{
  const valid={protocol:1 as const,kind:'project_tool_declarations' as const,repository_id:'repo_fixture',claude_skill_folders:null,claude_plugin_declarations:[{id:'plugin@market',enabled:false}],codex_plugin_declarations:null,claude_mcp:null,agent_skill_folders:null,codex_mcp:null,pi_skill_folders:null,pi_mcp:null,antigravity_mcp:null};
  expect(decodeProjectTools(valid)).toEqual(valid);
  for(const malformed of [[{id:'plugin@market',enabled:'yes'}],[{id:secret+'@market',enabled:true}],[{id:'plugin@market',enabled:false,installed:true}],[{id:'plugin@market',enabled:false,version:'1.2.3'}],[{id:'plugin@market',enabled:false,installPath:privatePath}],[{id:'plugin@market',enabled:true},{id:'plugin@market',enabled:false}]])expect(()=>decodeProjectTools({...valid,claude_plugin_declarations:malformed})).toThrow();
});

test('Codex project plugin choices remain separate from other checkouts and never assert installation',()=>{
 const home=mkdtempSync(join(tmpdir(),'rh-codex-project-plugins-'));
 try{
  const a=join(home,'a'),b=join(home,'b');
  for(const d of [a,b])mkdirSync(join(d,'.codex'),{recursive:true});
  writeFileSync(join(a,'.codex','config.toml'),'[plugins."sample@market"]\nenabled=true\n');
  writeFileSync(join(b,'.codex','config.toml'),'[plugins."sample@market"]\nenabled=false\n');
  expect(readProjectToolDeclarations(a).codex_plugin_declarations).toEqual([{id:'sample@market',enabled:true}]);
  expect(readProjectToolDeclarations(b).codex_plugin_declarations).toEqual([{id:'sample@market',enabled:false}]);
  writeFileSync(join(a,'.codex','config.toml'),'[mcp_servers]\n');
  expect(readProjectToolDeclarations(a).codex_plugin_declarations).toEqual([]);
  writeFileSync(join(a,'.codex','config.toml'),'[plugins."sample@market"]\nenabled="unknown"\n');
  expect(readProjectToolDeclarations(a).codex_plugin_declarations).toBeNull();
  const payload={protocol:1,kind:'project_tool_declarations',repository_id:'repo_fixture',...readProjectToolDeclarations(b)};
  expect(decodeProjectTools(payload).codex_plugin_declarations).toEqual([{id:'sample@market',enabled:false}]);
  expect(()=>decodeProjectTools({...payload,codex_plugin_declarations:[{id:'sample@market',enabled:false,installed:true}]})).toThrow();
 }finally{rmSync(home,{recursive:true,force:true});}
});
