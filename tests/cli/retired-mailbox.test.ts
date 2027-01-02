import { Database } from 'bun:sqlite';
import { expect,test } from 'bun:test';
import { mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync,existsSync,realpathSync,symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname,join,relative } from 'node:path';
import { cleanReinstall,planCleanReinstall } from '../../src/cli/installer/clean-reinstall';
import { mailboxServicePaths } from '../../src/effects/board/mailbox-paths';
import { acquireExclusiveDirectoryLock } from '../../src/effects/locking/exclusive-directory-lock';
import { MailboxStore } from '../../src/effects/board/mailbox-store';
import { recordPluginSelection, installStateFixturePath } from '../helpers/install-ownership';

const fixture = (run: (env:NodeJS.ProcessEnv,root:string)=>void, custom=false) => {
  const home=realpathSync(mkdtempSync(join(tmpdir(),'rh-retire-mailbox-')));
  const root=join(home,custom?'explicit-state':'.repo-harness');
  const env={HOME:home,USERPROFILE:home,REPO_HARNESS_HOME:root};
  mkdirSync(dirname(mailboxServicePaths(env).databasePath),{recursive:true});
  try {run(env,root);} finally {rmSync(home,{recursive:true,force:true});}
};
function oldDatabase(path:string) {
  const db=new Database(path);
  db.exec(readFileSync(new URL('../fixtures/mailbox-v1.sql',import.meta.url),'utf8'));
  db.exec("INSERT INTO business_actions VALUES ('unknown-effect','outcome_unknown');");
  db.close();
}
test.each([false,true])('explicit clean repair archives exact released v1 bytes under the selected RH home (custom=%s)',custom=>fixture((env,root)=>{
  const path=mailboxServicePaths(env).databasePath;
  oldDatabase(path);
  const bytes=readFileSync(path);
  expect(planCleanReinstall(env)).toEqual([path]);
  expect(readFileSync(path)).toEqual(bytes);
  const result=cleanReinstall(env);
  expect(result.paths).toEqual([path]); expect(result.archived).not.toBeNull();
  expect(existsSync(path)).toBe(false);
  const archived=join(result.archived!,relative(root,path));
  expect(readFileSync(archived)).toEqual(bytes);
  const db=new Database(archived,{readonly:true});
  try {expect(db.query('SELECT * FROM business_actions').all()).toEqual([{action_id:'unknown-effect',state:'outcome_unknown'}]);}
  finally {db.close();}
  expect(planCleanReinstall(env)).toEqual([]);
},custom));
test('unrecognized v1, current v2, and hot journal remain untouched',()=>fixture((env)=>{
  const path=mailboxServicePaths(env).databasePath;
  for(const version of [1,2,99]){
    const db=new Database(path);db.exec(`CREATE TABLE unknown (secret TEXT); INSERT INTO unknown VALUES ('preserve'); PRAGMA user_version=${version};`);db.close();
    const bytes=readFileSync(path);
    expect(planCleanReinstall(env)).toEqual([]);
    expect(cleanReinstall(env).archived).toBeNull();
    expect(readFileSync(path)).toEqual(bytes);
    rmSync(path);
  }
  oldDatabase(path);writeFileSync(path+'-journal','unknown');
  expect(planCleanReinstall(env)).toEqual([]);
  expect(cleanReinstall(env).archived).toBeNull();
  expect(readFileSync(path+'-journal','utf8')).toBe('unknown');
}));
test('active daemon ownership prevents a recognized old database from being moved',()=>fixture((env,root)=>{
  const path=mailboxServicePaths(env).databasePath;oldDatabase(path);
  const bytes=readFileSync(path);
  const lock=acquireExclusiveDirectoryLock(root,'mailbox/daemon.lock',{waitTimeoutMs:1});
  try {expect(planCleanReinstall(env)).toEqual([path]); expect(()=>cleanReinstall(env)).toThrow(); expect(readFileSync(path)).toEqual(bytes);}
  finally {lock.release();}
}));
test.skipIf(process.platform==='win32')('linked old mailbox is not classified for retirement',()=>fixture(env=>{
  const path=mailboxServicePaths(env).databasePath;
  const exterior=join(env.HOME!,'outside.sqlite');oldDatabase(exterior);
  const bytes=readFileSync(exterior);symlinkSync(exterior,path);
  expect(planCleanReinstall(env)).toEqual([]);
  expect(cleanReinstall(env).archived).toBeNull();
  expect(readFileSync(exterior)).toEqual(bytes);
}));

test('a current install record does not hide a v1 mailbox repair; current v2 and install state are not retired',()=>fixture((env)=>{
  recordPluginSelection(env,['architecture']);
  const state=installStateFixturePath(env);
  const installed=readFileSync(state);
  const path=mailboxServicePaths(env).databasePath;
  oldDatabase(path);
  expect(planCleanReinstall(env)).toEqual([path]);
  expect(cleanReinstall(env).paths).toEqual([path]);
  expect(readFileSync(state)).toEqual(installed);
  const fresh=new MailboxStore(path);fresh.close();
  const raw=new Database(path);expect(raw.query('PRAGMA user_version').get()).toEqual({user_version:2});raw.close();
  const bytes=readFileSync(path);
  expect(planCleanReinstall(env)).toEqual([]);
  expect(cleanReinstall(env).archived).toBeNull();
  expect(readFileSync(path)).toEqual(bytes);
  expect(readFileSync(state)).toEqual(installed);
}));
