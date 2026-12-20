import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { mailboxServicePaths } from '../src/effects/board/mailbox-paths.ts';
import { repoHarnessHome } from '../src/effects/repo-harness-home.ts';
import {
  prepareSeatSandboxWrapper,
  repoHarnessSandboxWritableDirs,
  SEAT_SANDBOX_HOSTS,
} from '../src/effects/runtime/seat-sandbox.ts';

const [root, bwrapBin, socketPath] = process.argv.slice(2);
const homeDir = join(root, 'home');
const tmpDir = realpathSync('/tmp');
const env = { HOME: homeDir, TMPDIR: tmpDir, PATH: '/usr/bin:/bin' };
if (mailboxServicePaths(env).socketPath !== socketPath) {
  throw new Error('The A0 fixture does not match the mailbox service path.');
}
const profiles = {};
for (const host of SEAT_SANDBOX_HOSTS) {
  const wrapper = prepareSeatSandboxWrapper({
    platform: 'linux',
    bwrapBin,
    host,
    editScope: 'workspace',
    homeDir,
    tmpDir,
    repoRoot: join(root, 'repo'),
    extraWritableDirs: repoHarnessSandboxWritableDirs(repoHarnessHome(env)),
    env,
  });
  // No HC_SOCKET or extra bind for the service. Measure the default worker mounts.
  profiles[host === 'antigravity' ? 'agy' : host] = wrapper.wrapArgv([
    '/usr/bin/env', '-i', ...wrapper.sandboxEnv,
    ...Object.entries(wrapper.env).map(([key, value]) => `${key}=${value}`),
  ]);
}
console.log(JSON.stringify(profiles));
