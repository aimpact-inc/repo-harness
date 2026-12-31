import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const destination = new URL('../src/core/operator/pm-brain-catalog.generated.json', import.meta.url);
const worker = fileURLToPath(new URL('./pm-brain-catalog-worker.ts', import.meta.url));

/** Package metadata discovery runs once at build/check time, not when a PM
 * reads the catalog. Strip inherited environment and disable dotenv. No
 * native harness executable is put on PATH or invoked.
 */
export async function generatePmBrainCatalog(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'rh-pm-catalog-'));
  try {
    const child = Bun.spawn([process.execPath, '--no-env-file', worker], {
      cwd: home, env: {
        HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home,
        TMPDIR: home, TEMP: home, TMP: home, PATH: '',
        ...(process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      }, stdout: 'pipe', stderr: 'pipe',
      signal: AbortSignal.timeout(30_000),
    });
    const [out, , status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (status !== 0) throw new Error('OAR catalog metadata worker failed (exit ' + status + ')');
    // Do not surface runtime diagnostics or unexpected provider data.
    if (out.length > 64_000) throw new Error('OAR catalog exceeds metadata budget');
    return out;
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const actual = await generatePmBrainCatalog();
  if (process.argv.includes('--write')) await writeFile(destination, actual);
  else if (actual !== await readFile(destination, 'utf8')) throw new Error('PM Brain catalog drift; regenerate with bun run build:pm-brain-catalog');
}
