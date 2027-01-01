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
    expect(decodeProjectTools(JSON.parse(ar.text))).toEqual({protocol:1,kind:'project_tool_declarations',repository_id:repoHarnessRepoIdFor(a),claude_skill_folders:['alpha'],claude_mcp:[{id:'alpha',hostname:null},{id:'docs',hostname:'docs.example.com'},{id:'private',hostname:null}],codex_skill_folders:null,codex_mcp:null});
    expect(decodeProjectTools(JSON.parse(br.text))).toMatchObject({repository_id:repoHarnessRepoIdFor(b),claude_skill_folders:['beta'],claude_mcp:[]});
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
    expect(readProjectToolDeclarations(root)).toEqual({claude_skill_folders:null,claude_mcp:null,codex_skill_folders:null,codex_mcp:null});
    mkdirSync(join(root,'.claude','skills'),{recursive:true}); writeFileSync(join(root,'.mcp.json'),'{}');
    expect(readProjectToolDeclarations(root)).toEqual({claude_skill_folders:[],claude_mcp:[],codex_skill_folders:null,codex_mcp:null});
    for (const invalid of ['{"mcpServers":{},"mcpServers":{}}', JSON.stringify({mcpServers:{a:{type:'stdio',url:'https://example.com'}}}),JSON.stringify({mcpServers:{a:{command:'echo',url:'https://example.com'}}}),JSON.stringify({mcpServers:{[secret]:{command:'echo'}}}),JSON.stringify({mcpServers:{a:{url:'https://example.com',headers:{Authorization:false}}}})]) {
      writeFileSync(join(root,'.mcp.json'),invalid);
      expect(readProjectToolDeclarations(root)).toEqual({claude_skill_folders:[],claude_mcp:null,codex_skill_folders:null,codex_mcp:null});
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
    expect(readProjectToolDeclarations(repo)).toEqual({claude_skill_folders:null,claude_mcp:null,codex_skill_folders:null,codex_mcp:null});
    rmSync(join(repo,'.claude')); mkdirSync(join(repo,'.claude','skills'),{recursive:true});
    symlinkSync(join(other,'.claude','skills','foreign'),join(repo,'.claude','skills','foreign'),'dir');
    expect(readProjectToolDeclarations(repo).claude_skill_folders).toBeNull();
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('closed public decoder refuses private fields, URLs, unsafe names and duplicate identities', () => {
  const valid = {protocol:1 as const,kind:'project_tool_declarations' as const,repository_id:'repo_fixture',claude_skill_folders:['skill'],claude_mcp:[{id:'doc',hostname:'docs.example.com'}],codex_skill_folders:null,codex_mcp:null};
  expect(decodeProjectTools(valid)).toEqual(valid);
  for (const invalid of [{...valid,root:privatePath},{...valid,claude_skill_folders:[secret]},{...valid,claude_skill_folders:['skill','skill']},{...valid,claude_mcp:[{id:'doc',hostname:'https://docs.example.com/mcp'}]},{...valid,claude_mcp:[{id:'doc',hostname:null,headers:{Authorization:secret}}]},{...valid,codex_skill_folders:[secret]},{...valid,codex_skill_folders:['same','same']},{...valid,codex_mcp:[{id:'doc',hostname:'https://codex.example.com/mcp'}]},{...valid,codex_mcp:[{id:'doc',hostname:null,headers:{Authorization:secret}}]}]) expect(()=>decodeProjectTools(invalid)).toThrow();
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
    expect(readProjectToolDeclarations(repo)).toEqual({claude_skill_folders:null,claude_mcp:[],codex_skill_folders:null,codex_mcp:null});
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
    expect(readProjectToolDeclarations(repo)).toEqual({claude_skill_folders:null,claude_mcp:null,codex_skill_folders:null,codex_mcp:null});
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
    expect(decodeProjectTools(JSON.parse(ar.text))).toMatchObject({repository_id:repoHarnessRepoIdFor(a),claude_skill_folders:null,claude_mcp:null,codex_skill_folders:['codex-a'],codex_mcp:[{id:'alpha',hostname:null},{id:'docs',hostname:'codex.example.com'},{id:'private',hostname:null}]});
    expect(decodeProjectTools(JSON.parse(br.text))).toMatchObject({repository_id:repoHarnessRepoIdFor(b),codex_skill_folders:[],codex_mcp:[]});
    for(const forbidden of [secret,privatePath,root,'private.example.com','Authorization','/mcp?','wrong-root']) expect(ar.text).not.toContain(forbidden);
    expect(readFileSync(join(a,'.codex','config.toml'),'utf8')).toBe(config);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('missing, malformed, duplicate or oversize Codex source stays unknown independently of Claude', () => {
  const root = mkdtempSync(join(tmpdir(),'rh-project-codex-tools-'));
  try {
    setup(root,'claude-skill'); writeFileSync(join(root,'.mcp.json'),'{}');
    expect(readProjectToolDeclarations(root)).toMatchObject({claude_skill_folders:['claude-skill'],claude_mcp:[],codex_skill_folders:null,codex_mcp:null});
    mkdirSync(join(root,'.codex')); mkdirSync(join(root,'.agents','skills'),{recursive:true});
    for(const invalid of ['[mcp_servers.a]\ncommand = "fixture"\nurl = "https://example.com"', '[mcp_servers.a]\ncommand = "x"\n[mcp_servers.a]\ncommand = "y"','[mcp_servers.a]\nurl = "not-a-url"', `[mcp_servers."${secret}"]\ncommand = "fixture"`]) {
      writeFileSync(join(root,'.codex','config.toml'),invalid);
      expect(readProjectToolDeclarations(root)).toMatchObject({claude_skill_folders:['claude-skill'],claude_mcp:[],codex_skill_folders:[],codex_mcp:null});
    }
    writeFileSync(join(root,'.codex','config.toml'),Buffer.alloc(1024*1024+1,32)); expect(readProjectToolDeclarations(root).codex_mcp).toBeNull();
    setupCodexSkill(root,secret); expect(readProjectToolDeclarations(root).codex_skill_folders).toBeNull();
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
    expect(readProjectToolDeclarations(repo)).toMatchObject({codex_skill_folders:['valid'],codex_mcp:null});
    rmSync(join(repo,'.codex')); mkdirSync(join(repo,'.codex')); writeFileSync(join(repo,'.codex','config.toml'),'[mcp_servers]');
    symlinkSync(join(other,'.agents','skills','outside'),join(repo,'.agents','skills','outside'),'dir');
    expect(readProjectToolDeclarations(repo)).toMatchObject({codex_skill_folders:null,codex_mcp:[]});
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
