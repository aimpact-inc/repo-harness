import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSetupNativeTools } from '../../src/effects/setup/native-tools';
import { decodeSetupNativeTools } from '../../src/core/setup/native-tools';

const fakeSecret='ghp_FAKEFAKEFAKEFAKEFAKEFAKE0123';
const fakePath='/synthetic/private/plugin';
function fixture(){
 const home=mkdtempSync(join(tmpdir(),'setup-native-tools-'));
 mkdirSync(join(home,'.claude','plugins'),{recursive:true});
 mkdirSync(join(home,'.codex'));
 const claude=join(home,'.claude','plugins','installed_plugins.json');
 const codex=join(home,'.codex','config.toml');
 const registry=(plugins:Record<string,unknown>)=>writeFileSync(claude,JSON.stringify({version:2,plugins}));
 return {home,claude,codex,registry,close:()=>rmSync(home,{recursive:true,force:true})};
}

test('strict standard global scope returns only safe installed plugin IDs/SemVer and configured MCP IDs/hostname',()=>{
 const f=fixture();try{
  f.registry({
   'zeta@market':[{scope:'project',version:'7.2.0',projectPath:fakePath}],
   'beta@market':[{scope:'user',version:'1.2.3-beta.1',installPath:fakePath,secret:fakeSecret}],
   'alpha@official':[{scope:'user',version:'commit-sha-non-semver',installPath:fakePath}],
  });
  writeFileSync(f.codex,`[mcp_servers.zeta]
command = "${fakePath}"
args = ["${fakeSecret}"]
[mcp_servers.alpha]
url = "https://docs.example.com/hidden/mcp?key=${fakeSecret}"
http_headers = {Authorization = "${fakeSecret}"}
[mcp_servers.beta]
url = "https://user:${fakeSecret}@private.example.com/path"
enabled = false
`);
  const before=[readFileSync(f.claude,'utf8'),readFileSync(f.codex,'utf8')];
  const observed=readSetupNativeTools({HOME:f.home});
  expect(observed).toEqual({
   claude_plugins:[{id:'alpha@official',version:null},{id:'beta@market',version:'1.2.3-beta.1'}],
   codex_mcp:[{id:'alpha',hostname:'docs.example.com'},{id:'beta',hostname:null},{id:'zeta',hostname:null}],
  });
  expect(decodeSetupNativeTools(observed)).toEqual(observed);
  expect(JSON.stringify(observed)).not.toContain(fakeSecret);
  expect(JSON.stringify(observed)).not.toContain(fakePath);
  expect(JSON.stringify(observed)).not.toContain('private.example.com');
  expect(JSON.stringify(observed)).not.toContain('/hidden/mcp');
  expect([readFileSync(f.claude,'utf8'),readFileSync(f.codex,'utf8')]).toEqual(before);
 }finally{f.close();}
});

test('unsupported overrides and invalid/missing provider files remain independently unknown; valid empty differs',()=>{
 const f=fixture();try{
  expect(readSetupNativeTools({HOME:f.home})).toEqual({claude_plugins:null,codex_mcp:null});
  f.registry({});writeFileSync(f.codex,'[mcp_servers]\n');
  expect(readSetupNativeTools({HOME:f.home})).toEqual({claude_plugins:[],codex_mcp:[]});
  expect(readSetupNativeTools({HOME:f.home,CLAUDE_CONFIG_DIR:''})).toEqual({claude_plugins:null,codex_mcp:[]});
  expect(readSetupNativeTools({HOME:f.home,CODEX_HOME:'/fake'})).toEqual({claude_plugins:[],codex_mcp:null});
  expect(readSetupNativeTools({HOME:'relative'})).toEqual({claude_plugins:null,codex_mcp:null});
  writeFileSync(f.claude,'{"version":1,"plugins":{}}');
  expect(readSetupNativeTools({HOME:f.home})).toEqual({claude_plugins:null,codex_mcp:[]});
  writeFileSync(f.claude,'{"version":2,"plugins":{},"plugins":{}}');
  expect(readSetupNativeTools({HOME:f.home})).toEqual({claude_plugins:null,codex_mcp:[]});
  f.registry({'a@market':[{scope:'user',version:'1.2.3'},{scope:'user',version:'2.0.0'}]});
  expect(readSetupNativeTools({HOME:f.home})).toEqual({claude_plugins:null,codex_mcp:[]});
  f.registry({});
  writeFileSync(f.codex,'[mcp_servers.a]\ncommand = ["bad"]\n');
  expect(readSetupNativeTools({HOME:f.home})).toEqual({claude_plugins:[],codex_mcp:null});
  writeFileSync(f.codex,'[mcp_servers.a]\nurl = "not-a-url"\n');
  expect(readSetupNativeTools({HOME:f.home})).toEqual({claude_plugins:[],codex_mcp:null});
 }finally{f.close();}
});

test('unsafe identifiers and oversized or malformed files do not become displayed entries',()=>{
 const f=fixture();try{
  f.registry({[fakeSecret+'@market']:[{scope:'user',version:'1.0.0'}]});
  writeFileSync(f.codex,`[mcp_servers."${fakeSecret}"]\ncommand = "echo"\n`);
  expect(readSetupNativeTools({HOME:f.home})).toEqual({claude_plugins:null,codex_mcp:null});
  writeFileSync(f.claude,Buffer.alloc(1024*1024+1,32));
  writeFileSync(f.codex,Buffer.from([0xff,0xfe]));
  expect(readSetupNativeTools({HOME:f.home})).toEqual({claude_plugins:null,codex_mcp:null});
 }finally{f.close();}
});

test.skipIf(process.platform==='win32')('symbolic links never extend metadata scan to another source',()=>{
 const f=fixture();try{
  const other=join(f.home,'private-config');
  writeFileSync(other,'{"version":2,"plugins":{}}');
  symlinkSync(other,f.claude);writeFileSync(f.codex,'[mcp_servers]\n');
  expect(readSetupNativeTools({HOME:f.home})).toEqual({claude_plugins:null,codex_mcp:[]});
  const old=join(f.home,'.codex');rmSync(old,{recursive:true});
  const dir=join(f.home,'foreign');mkdirSync(dir);writeFileSync(join(dir,'config.toml'),'[mcp_servers]\n');
  symlinkSync(dir,old,'dir');
  expect(readSetupNativeTools({HOME:f.home})).toEqual({claude_plugins:null,codex_mcp:null});
 }finally{f.close();}
});

test('decoder rejects any raw URL, path, secret, extra fields, invalid SemVer and duplicate or unsorted entries',()=>{
 const valid={claude_plugins:[{id:'a@market',version:'1.2.3'}],codex_mcp:[{id:'docs',hostname:'docs.example.com'}]};
 expect(decodeSetupNativeTools(valid)).toEqual(valid);
 for(const invalid of [
  {...valid,privatePath:fakePath},
  {...valid,claude_plugins:[{id:'a@market',version:'1.2.3-01'}]},
  {...valid,claude_plugins:[{id:'a@market',version:fakeSecret}]},
  {...valid,claude_plugins:[{id:'a@market',version:'1.2.3',installPath:fakePath}]},
  {...valid,codex_mcp:[{id:'docs',hostname:'https://docs.example.com/mcp'}]},
  {...valid,codex_mcp:[{id:fakeSecret,hostname:null}]},
  {...valid,codex_mcp:[{id:'docs',hostname:null},{id:'docs',hostname:null}]},
  {...valid,codex_mcp:[{id:'zeta',hostname:null},{id:'alpha',hostname:null}]},
 ]) expect(decodeSetupNativeTools(invalid)).toBeNull();
});
