import { expect,test } from 'bun:test';
import { mkdirSync,mkdtempSync,rmSync,writeFileSync,symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { readRepositoryOnboardingFacts,onboardingToolCommand } from '../../src/effects/setup/repository-onboarding';
import { decodeRepositoryOnboardingFacts } from '../../src/core/operator/repository-onboarding';

test.skipIf(process.platform==='win32')('actual local Git and fake native tool scripts observe status without exposing outputs or changing remote',async()=>{
  const root=mkdtempSync(join(tmpdir(),'onboarding-facts-'));
  try{
    const home=join(root,'home'),bin=join(root,'bin'),repo=join(root,'repo');
    for(const dir of [home,bin,repo])mkdirSync(dir);
    const git=Bun.which('git',{PATH:process.env.PATH??''})!;
    expect(git).toBeTruthy();
    expect(spawnSync(git,['init',repo]).status).toBe(0);
    symlinkSync(git,join(bin,'git'));
    const executable=(name:string,text:string)=>writeFileSync(join(bin,name),'#!/bin/sh\n'+text,{mode:0o700});
    executable('gh','case "$1" in --version) echo "gh version 2.99.0";; auth) echo "private login account";; *) exit 1;; esac\n');
    executable('cloudflare','case "$1" in --version) echo "cf 1.0.1";; auth) echo "private account";; *) exit 1;; esac\n');
    executable('brew','exit 0\n');executable('node','exit 0\n');executable('npm','exit 0\n');
    const env={...process.env,HOME:home,PATH:bin,GH_REPO:'foreign/repo'};
    const local=await readRepositoryOnboardingFacts(repo,'repo_fixture',env);
    expect(local).toMatchObject({github:'local_only',tools:{gh:'present',cf:'present'},github_auth:'authenticated',cf_auth:'authenticated',actions:['login_gh','login_cf']});
    expect(decodeRepositoryOnboardingFacts(local)).toEqual(local);
    expect(JSON.stringify(local)).not.toContain('private');
    expect(spawnSync(git,['-C',repo,'remote','add','origin','https://github.com/owner/project.git']).status).toBe(0);
    const configured=await readRepositoryOnboardingFacts(repo,'repo_fixture',env);
    expect(configured.github).toBe('configured');expect(JSON.stringify(configured)).not.toContain('owner/project');
    expect(onboardingToolCommand('install_gh',env)).toEqual([join(bin,'brew'),'install','gh']);
    expect(onboardingToolCommand('install_cf',env)).toEqual([join(bin,'npm'),'install','--global','cf@latest']);
    expect(onboardingToolCommand('login_cf',env)).toEqual([join(bin,'cloudflare'),'auth','login']);
    rmSync(join(bin,'cloudflare'));executable('cf','echo "Cloud Foundry cf version 8.0.0"\n');
    expect((await readRepositoryOnboardingFacts(repo,'repo_fixture',env)).tools.cf).toBe('unknown');
    expect(onboardingToolCommand('login_cf',env)).toBeNull();
    executable('gh','case "$1" in --version) echo "gh version 2.99.0";; auth) echo "You are not logged in to any GitHub hosts" >&2; exit 1;; esac\n');
    expect((await readRepositoryOnboardingFacts(repo,'repo_fixture',env)).github_auth).toBe('unauthenticated');
    executable('gh','case "$1" in --version) echo "gh version 2.99.0";; auth) echo "network unavailable" >&2; exit 1;; esac\n');
    expect((await readRepositoryOnboardingFacts(repo,'repo_fixture',env)).github_auth).toBe('unknown');
    rmSync(join(bin,'gh'));rmSync(join(bin,'cf'));
    expect(await readRepositoryOnboardingFacts(repo,'repo_fixture',env)).toMatchObject({github:'configured',tools:{gh:'missing',cf:'missing'},github_auth:'unknown',cf_auth:'unknown',actions:['install_gh','install_cf']});
  }finally{rmSync(root,{recursive:true,force:true});}
});
