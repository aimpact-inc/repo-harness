import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { realpathSync } from 'node:fs';
import { githubRemoteRepository } from '../../core/board/source';
import { REPOSITORY_ONBOARDING_TOOL_ACTIONS,type RepositoryOnboardingToolAction,type RepositoryOnboardingFactsV1 } from '../../core/operator/repository-onboarding';
import { gitExecFile,withoutRepositorySelectingGitEnv } from '../git/runner';

type Command=readonly [string,...string[]];
const which=(name:string,env:NodeJS.ProcessEnv)=>Bun.which(name,{PATH:env.PATH??''});
/** Only the official npm alias/package. Do not mistake the unrelated Cloud Foundry cf binary for Cloudflare. */
export function cloudflareCli(env:NodeJS.ProcessEnv):string|null {
  const alias=which('cloudflare',env);
  if(alias)return alias;
  const cf=which('cf',env);
  if(cf)try{if(/[/\\]node_modules[/\\]cf[/\\]/u.test(realpathSync(cf)))return cf;}catch{/* no package identity */}
  return null;
}

/** Native interactive user-selected action. Fixed official command/argv only; no shell, deployment, or login replay. */
export function onboardingToolCommand(action:RepositoryOnboardingToolAction,env:NodeJS.ProcessEnv,platform=process.platform):Command|null {
  switch(action){
    case 'install_gh': {
      if(platform==='win32'){const winget=which('winget',env);return winget?[winget,'install','--id','GitHub.cli','--exact']:null;}
      const brew=which('brew',env);return brew?[brew,'install','gh']:null;
    }
    case 'login_gh': {const gh=which('gh',env);return gh?[gh,'auth','login','--hostname','github.com','--web']:null;}
    case 'install_cf': {
      const npm=which('npm',env),node=which('node',env);
      // Native Node runtime, not bun. The official npm package exposes cf AND cloudflare.
      return npm&&node?[npm,'install','--global','cf@latest']:null;
    }
    case 'login_cf': {const cf=cloudflareCli(env);return cf?[cf,'auth','login']:null;}
  }
}
interface Result {readonly ok:boolean;readonly output:string}
async function run(command:Command,env:NodeJS.ProcessEnv,cwd:string):Promise<Result>{
  return new Promise(resolve=>{
    execFile(command[0],[...command.slice(1)],{cwd,env,encoding:'utf8',timeout:4_000,maxBuffer:128*1024,windowsHide:true},(err,stdout,stderr)=>{
      resolve({ok:!err,output:stdout+'\n'+stderr});
    });
  });
}
export async function readRepositoryOnboardingFacts(root:string,id:string,env:NodeJS.ProcessEnv=process.env):Promise<RepositoryOnboardingFactsV1>{
  const clean=withoutRepositorySelectingGitEnv({...env,GH_PROMPT_DISABLED:'1',GIT_TERMINAL_PROMPT:'0',GH_HOST:'github.com',NO_COLOR:'1'});
  delete clean.GH_REPO;
  // A host process must not execute a project-local npm dependency or load a project .env for a global login probe.
  const home=env.HOME??env.USERPROFILE;
  const cwd=home&&isAbsolute(home)?home:process.cwd();
  const gh=which('gh',env),cf=cloudflareCli(env);
  const [remotes,ghVersion,cfVersion]=await Promise.all([
    gitExecFile(['remote','-v'],{cwd:root,env:clean,signal:AbortSignal.timeout(4_000)}).catch(()=>null),
    gh?run([gh,'--version'],clean,cwd):null,
    cf?run([cf,'--version'],clean,cwd):null,
  ]);
  const github=remotes===null?'unknown':remotes.split(/\r?\n/u).some(line=>{
    const m=/^\S+\s+(\S+)\s+\(fetch\)$/u.exec(line);
    return !!m&&githubRemoteRepository(m[1]!)!==null;
  })?'configured':'local_only';
  const ghState=gh===null?'missing':ghVersion?.ok&&/\bgh version \d+\./u.test(ghVersion.output)?'present':'unknown';
  const cfState=cf===null?(which('cf',env)?'unknown':'missing'):cfVersion?.ok&&/\b\d+\.\d+\.\d+/u.test(cfVersion.output)?'present':'unknown';
  const [ghAuth,cfAuth]=await Promise.all([
    ghState==='present'?run([gh!,'auth','status','--hostname','github.com'],clean,cwd):null,
    cfState==='present'?run([cf!,'auth','whoami'],clean,cwd):null,
  ]);
  const auth=(r:Result|null):RepositoryOnboardingFactsV1['github_auth']=>r?.ok?'authenticated':r&&/not logged in|not authenticated|no (?:active )?(?:account|credentials|profile)|not signed in/iu.test(r.output)?'unauthenticated':'unknown';
  const actions=REPOSITORY_ONBOARDING_TOOL_ACTIONS.filter(action=>{
    const state=action.endsWith('_gh')?ghState:cfState;
    return (action.startsWith('install_')?state==='missing'||(action==='install_cf'&&state==='unknown'):state==='present')&&onboardingToolCommand(action,env)!==null;
  });
  return {protocol:1,kind:'repository_onboarding_facts',repository_id:id,github,tools:{gh:ghState,cf:cfState},github_auth:auth(ghAuth),cf_auth:auth(cfAuth),actions};
}
