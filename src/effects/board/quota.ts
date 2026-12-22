import { execFile, spawn } from 'node:child_process';
import { retryWindowsSharingRace } from '../atomic-append';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { version as PACKAGE_VERSION } from '../../../package.json';
import {
  AGY_QUOTA_DISABLED_REASON,
  buildQuotaReport,
  CLAUDE_QUOTA_CAPTURE_PATH,
  decodeAgyUsage,
  decodeClaudeQuotaCapture,
  decodeCodexRateLimitsResult,
  decodeGoogleAiUltraExhaustionMark,
  decodeMagpieCodexQuota,
  GOOGLE_AI_ULTRA_EXHAUSTION_PATH,
  googleAiUltraQuotaReading,
  QUOTA_CACHE_TTL_MS,
  quotaReadingFromReport,
  unknownQuotaReading,
  type AgyQuotaAccount,
  type ClaudeQuotaCapture,
  type CodexCreditRouting,
  type GoogleAiUltraExhaustionMark,
  type QuotaAccount,
  type QuotaCacheEntryMeta,
  type QuotaReading,
  type QuotaReport,
} from '../../core/board/seats-dispatch/quota';
import { seatAccount, unavailableDefaultSeatReason } from '../../core/board/seats-dispatch/seat-routing';
import { allSeatIds, getSeatConfig, seatHostId } from '../../core/board/seats-settings';
import { agyEnvironment, agyProbeEnv, type AgyProbe } from './seats-catalog';
import { readAgyInstallation, readNativeAgyCatalog } from './host-catalog-reader';
import { readSeatsConfiguration, type SeatsConfiguration } from './seats-dispatch/seats-configuration';
import { quotaProviderKey, readQuotaCache, recordQuotaDayStarts, reusableCachedEntry, writeQuotaCache, type CachedAccountHit } from './seats-dispatch/quota-cache';
import { resolveWindowsLaunchTarget, resolveWindowsPathCommand } from '../process-windows-launcher.mjs';

const CODEX_READ_TIMEOUT_MS = 20_000;
const MAGPIE_READ_TIMEOUT_MS = 15_000;
const AGY_USAGE_TIMEOUT_MS = 10_000;
const AGY_USAGE_MAX_BYTES = 1024 * 1024;

export interface ReadQuotaReportOptions {
  /** Reuse a cached report younger than this interval (ms). `0` forces a live provider probe. */
  readonly maxAgeMs?: number;
  /** Clock source for cache TTL, probe timestamps, and staleness classification. */
  readonly now?: () => number;
  /** Additional provider accounts required by the caller (for example a resolved council member). */
  readonly extraAccounts?: readonly QuotaAccount[];
  /** Already-resolved seats configuration so callers never trigger a second host probe (#4031). */
  readonly seatsConfiguration?: SeatsConfiguration;
  /** Already-verified agy catalog probe so uncached quota reads reuse it without a second catalog probe (#4031). */
  readonly agyProbe?: AgyProbe;
}

/**
 * Classify the provider readings at the caller's exhaustion line, sharing one TTL cache under `~/.repo-harness/quota/`
 * across callers so provider probes run at most once per interval per provider profile.
 */
export async function readQuotaReport(
  env: NodeJS.ProcessEnv,
  exhaustedAtOrAboveUsed: number,
  options: ReadQuotaReportOptions = {},
): Promise<QuotaReport> {
  const maxAgeMs = options.maxAgeMs ?? QUOTA_CACHE_TTL_MS;
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
    throw new RangeError('maxAgeMs must be a non-negative finite number');
  }
  const now = options.now ?? Date.now;
  const nowMs = now();
  const seatsConfiguration = options.seatsConfiguration ?? readSeatsConfiguration(env);
  const { seats, overrides, enabled_runtimes, unavailable_defaults } = seatsConfiguration;
  const agyProbe = options.agyProbe ?? seatsConfiguration.agy_probe;
  const claude = readClaudeQuota(env);
  const accounts = new Set<QuotaAccount | null>(allSeatIds(seats).flatMap(id => {
    if (unavailableDefaultSeatReason(id, unavailable_defaults, overrides) !== null) return [];
    const seat = getSeatConfig(seats, id);
    return seat === null ? [] : [seatAccount(seat)];
  }));
  for (const account of options.extraAccounts ?? []) accounts.add(account);
  const agyAccounts = (['agy_gemini', 'agy_other'] as const).filter(account => accounts.has(account));
  const agyEnabled = enabled_runtimes.includes(seatHostId('agy'));

  const cached = maxAgeMs > 0 ? readQuotaCache(env) : null;
  const codexKey = quotaProviderKey('chatgpt', env);
  const agyKeys = new Map<AgyQuotaAccount, string>(agyAccounts.map(account => [account, quotaProviderKey(account, env)]));
  const cachedCodex = reusableCachedEntry(cached, 'chatgpt', codexKey, nowMs, maxAgeMs);
  const cachedAgy = !agyEnabled || agyAccounts.length === 0
    ? null
    : agyAccounts.map(account => reusableCachedEntry(cached, account, agyKeys.get(account)!, nowMs, maxAgeMs));
  const reuseAgy = cachedAgy !== null
    && cachedAgy.every((hit): hit is CachedAccountHit => hit !== null && hit.report.reason !== AGY_QUOTA_DISABLED_REASON);

  const [codex, agy] = await Promise.all([
    cachedCodex !== null
      ? Promise.resolve(quotaReadingFromReport(cachedCodex.report, seats.routing))
      : readCodexQuota(env, PACKAGE_VERSION, CODEX_READ_TIMEOUT_MS, seats.routing, process.platform, now),
    !agyEnabled || agyAccounts.length === 0
      ? readAgyQuota(env, agyAccounts, agyEnabled, now, agyProbe)
      : reuseAgy
        ? Promise.resolve(cachedAgy.map(hit => quotaReadingFromReport(hit.report)))
        : readAgyQuota(env, agyAccounts, agyEnabled, now, agyProbe),
  ]);
  const readings = [claude, codex, ...agy];
  if (accounts.has('google_ai_ultra')) {
    readings.push(readGoogleAiUltraQuota(env, nowMs));
  }
  if (accounts.has('gemini_app')) {
    readings.push(unknownQuotaReading('gemini_app', 'no Gemini App quota reader'));
  }
  const probed = cachedCodex === null || (agyEnabled && agyAccounts.length > 0 && !reuseAgy);
  const reportNowMs = probed ? now() : nowMs;
  const report = buildQuotaReport(readings, reportNowMs, exhaustedAtOrAboveUsed, recordQuotaDayStarts(readings, env, reportNowMs));
  if (probed) {
    const fetchedAt = new Date(reportNowMs).toISOString();
    const cacheMeta: Partial<Record<QuotaAccount, QuotaCacheEntryMeta>> = {
      claude: { fetched_at: fetchedAt, provider_key: quotaProviderKey('claude', env) },
      chatgpt: cachedCodex !== null ? cachedCodex.meta : { fetched_at: fetchedAt, provider_key: codexKey },
    };
    for (let i = 0; i < agyAccounts.length; i += 1) {
      const account = agyAccounts[i]!;
      cacheMeta[account] = reuseAgy ? cachedAgy[i]!.meta : { fetched_at: fetchedAt, provider_key: agyKeys.get(account)! };
    }
    if (accounts.has('google_ai_ultra')) {
      cacheMeta.google_ai_ultra = { fetched_at: fetchedAt, provider_key: quotaProviderKey('google_ai_ultra', env) };
    }
    if (accounts.has('gemini_app')) {
      cacheMeta.gemini_app = { fetched_at: fetchedAt, provider_key: quotaProviderKey('gemini_app', env) };
    }
    try {
      // The share of today is derived again at each read, so the cache holds the readings only.
      writeQuotaCache({ ...report, accounts: report.accounts.map(({ day: _day, ...account }) => account), cache: cacheMeta }, env, reportNowMs);
    } catch {
      // Preserve unowned files and keep quota reads available if the cache path is unwritable.
    }
  }
  return report;
}

async function readAgyQuota(
  env: NodeJS.ProcessEnv,
  accounts: readonly AgyQuotaAccount[],
  enabled: boolean,
  now: () => number = Date.now,
  verifiedProbe?: AgyProbe,
): Promise<QuotaReading[]> {
  if (accounts.length === 0) return [];
  const unknown = (reason: string) => accounts.map(account => unknownQuotaReading(account, reason));
  if (!enabled) return unknown(AGY_QUOTA_DISABLED_REASON);
  try {
    let command: string;
    const cwd = mkdtempSync(join(tmpdir(), 'rh-agy-quota-'));
    try {
      if (verifiedProbe !== undefined) {
        switch (verifiedProbe.kind) {
          case 'not_installed': return unknown('agy is not installed');
          case 'unsupported': return unknown('agy installation is unsupported');
          case 'signed_out': return unknown('agy is signed out');
          case 'catalog_unknown':
          case 'unknown': return unknown('agy sign-in could not be verified');
          case 'available':
            command = verifiedProbe.installation.command;
            break;
        }
      } else {
        const context = { cwd, env: agyEnvironment(env) };
        const installation = await readAgyInstallation(context);
        if (installation.kind === 'not_found') return unknown('agy is not installed');
        if (installation.kind === 'unknown') return unknown('agy quota probe failed');
        if (installation.kind !== 'available') return unknown('agy installation is unsupported');
        const catalog = await readNativeAgyCatalog(installation, context);
        if (catalog.kind === 'signed_out') return unknown('agy is signed out');
        if (catalog.kind !== 'ok') return unknown('agy sign-in could not be verified');
        command = installation.command;
      }
      const usage = await runAgyUsage(command, cwd, agyProbeEnv(env));
      if (!usage.ok) return unknown(usage.reason);
      const readings = decodeAgyUsage(usage.stdout, new Date(now()).toISOString());
      return readings === null ? unknown('agy /usage returned invalid quota rows') : accounts.map(account => readings[account]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  } catch {
    return unknown('agy quota probe failed');
  }
}

function runAgyUsage(command: string, cwd: string, env: NodeJS.ProcessEnv): Promise<
  { ok: true; stdout: string } | { ok: false; reason: string }
> {
  return new Promise(resolve => {
    const target = process.platform === 'win32'
      ? resolveWindowsLaunchTarget(command, { env, platform: process.platform })
      : null;
    if (target?.launchError) {
      resolve({ ok: false, reason: 'agy quota probe failed' });
      return;
    }
    // agy can open the controlling terminal even when stdin is closed.
    const child = spawn(target?.command ?? command, [...(target?.args ?? []), '-p', '/usage'], { cwd, env, stdio: ['ignore', 'pipe', 'ignore'], detached: true, windowsHide: true });
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = (result: { ok: true; stdout: string } | { ok: false; reason: string }) => {
      clearTimeout(timer);
      resolve(result);
    };
    const stop = (reason: string) => {
      finish({ ok: false, reason });
      child.stdout.destroy();
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => stop('agy /usage timed out'), AGY_USAGE_TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > AGY_USAGE_MAX_BYTES) stop('agy /usage output is too large');
      else chunks.push(chunk);
    });
    child.once('error', () => finish({ ok: false, reason: 'agy quota probe failed' }));
    child.once('close', code => {
      if (code === 0) finish({ ok: true, stdout: Buffer.concat(chunks).toString('utf8') });
      else finish({ ok: false, reason: code === 2 ? 'agy API-key login has no account quota' : 'agy quota probe failed' });
    });
  });
}

function claudeCapturePath(env: NodeJS.ProcessEnv): string {
  return join(env.HOME ?? homedir(), ...CLAUDE_QUOTA_CAPTURE_PATH);
}

export function googleAiUltraExhaustionPath(env: NodeJS.ProcessEnv): string {
  return join(env.HOME ?? homedir(), ...GOOGLE_AI_ULTRA_EXHAUSTION_PATH);
}

/** Reads the operator's exhaustion mark (#4264). A missing mark has no reader; an unreadable one is unknown with its reason. */
export function readGoogleAiUltraQuota(env: NodeJS.ProcessEnv, nowMs: number): QuotaReading {
  let text: string;
  try {
    text = readFileSync(googleAiUltraExhaustionPath(env), 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT'
      ? googleAiUltraQuotaReading(null, nowMs)
      : unknownQuotaReading('google_ai_ultra', `exhaustion mark unreadable (${code})`);
  }
  let mark: GoogleAiUltraExhaustionMark;
  try { mark = decodeGoogleAiUltraExhaustionMark(JSON.parse(text)); }
  catch { return unknownQuotaReading('google_ai_ultra', 'exhaustion mark invalid'); }
  return googleAiUltraQuotaReading(mark, nowMs);
}

/** Marks the Google AI Ultra allowance used up until `resetsAt` (mode 0600, written by unique temp file and rename). */
export function writeGoogleAiUltraExhaustionMark(resetsAt: Date, env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): GoogleAiUltraExhaustionMark {
  const mark = decodeGoogleAiUltraExhaustionMark({ marked_at: now.toISOString(), resets_at: resetsAt.toISOString() });
  const path = googleAiUltraExhaustionPath(env);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(mark)}\n`, { mode: 0o600, flag: 'wx' });
    retryWindowsSharingRace(() => renameSync(temp, path));
  } finally {
    rmSync(temp, { force: true });
  }
  return mark;
}

/** Removes the mark. Returns false when there was none. */
export function clearGoogleAiUltraExhaustionMark(env: NodeJS.ProcessEnv = process.env): boolean {
  const path = googleAiUltraExhaustionPath(env);
  try {
    retryWindowsSharingRace(() => rmSync(path));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Reads only the capture file that the Q2 status line route writes. */
export function readClaudeQuota(env: NodeJS.ProcessEnv = process.env): QuotaReading {
  const path = claudeCapturePath(env);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return unknownQuotaReading('claude', code === 'ENOENT' ? 'no capture' : `capture unreadable (${code})`);
  }
  let value: unknown;
  try { value = JSON.parse(text); } catch { return unknownQuotaReading('claude', 'capture is not JSON'); }
  return decodeClaudeQuotaCapture(value);
}

/**
 * Writes the status line `rate_limits` object, unchanged, with a new
 * `observed_at`. The reader's decoder checks the capture first: a capture
 * that it rejects is not written, and the old file stays. Concurrent sessions
 * each write a unique temp file and rename it, so a reader never sees a
 * partial file.
 */
function writeClaudeQuotaCapture(rateLimits: unknown, now: Date, env: NodeJS.ProcessEnv = process.env): QuotaReading {
  const capture = { observed_at: now.toISOString(), rate_limits: rateLimits };
  const reading = decodeClaudeQuotaCapture(capture);
  if (reading.reason !== null) return reading;
  // The decoder accepted the object, so it has the ClaudeQuotaCapture shape.
  const accepted = capture as ClaudeQuotaCapture;
  const path = claudeCapturePath(env);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(accepted)}\n`, { mode: 0o600, flag: 'wx' });
    retryWindowsSharingRace(() => renameSync(temp, path));
  } finally {
    rmSync(temp, { force: true });
  }
  return reading;
}

const STATUS_LINE_LABELS: Readonly<Record<string, string>> = { five_hour: '5h', seven_day: '7d' };

export interface ClaudeStatusLineResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * The `repo-harness-hook statusline` handler for the Claude Code status line
 * stdin `rate_limits` value (https://code.claude.com/docs/en/statusline). It
 * prints each window with a reading, for example `5h 12% · 7d 30%`; an absent
 * window is left out. Without `rate_limits` it writes nothing, keeps the old
 * capture and prints an empty line.
 */
export function runClaudeStatusLine(rateLimits: unknown, env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): ClaudeStatusLineResult {
  if (rateLimits === undefined) return { exitCode: 0, stdout: '\n', stderr: '' };
  const reading = writeClaudeQuotaCapture(rateLimits, now, env);
  if (reading.reason !== null) {
    return { exitCode: 1, stdout: '', stderr: `repo-harness-hook statusline: capture not written: ${reading.reason}\n` };
  }
  const line = reading.windows
    .filter(window => window.used_percent !== null)
    .map(window => `${STATUS_LINE_LABELS[window.window]} ${Math.round(window.used_percent!)}%`)
    .join(' · ');
  return { exitCode: 0, stdout: `${line}\n`, stderr: '' };
}

/** Keep the native account authoritative when it returns a quota signal. */
export async function readCodexQuota(env: NodeJS.ProcessEnv, clientVersion: string, timeoutMs = CODEX_READ_TIMEOUT_MS,
  routing?: CodexCreditRouting, platform = process.platform, now: () => number = Date.now): Promise<QuotaReading> {
  const native = await readCodexAppServerQuota(env, clientVersion, timeoutMs, platform, now);
  const nativeAnswered = native.reason === null && (native.codex?.credits != null
    || native.codex?.rate_limit_reached_type != null || native.windows.some(window => window.used_percent !== null && window.resets_at !== null));
  const reading = nativeAnswered ? native : (await readMagpieCodexQuota(env, platform)) ?? native;
  if (!reading.codex?.credits) return reading;
  const { codex_credit_mode, codex_credit_floor } = routing ?? readSeatsConfiguration(env).seats.routing;
  return { ...reading, credit_routing: { codex_credit_mode, codex_credit_floor } };
}

async function readMagpieCodexQuota(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<QuotaReading | null> {
  const target = platform === 'win32' ? resolveWindowsPathCommand('magpie', { env, platform, requireDirectLaunch: true }) : undefined;
  if (target === null) return null;
  const args = [...(target?.args ?? []), 'quota', 'codex', '--json'];
  return new Promise(resolve => {
    execFile(target?.command ?? 'magpie', args, { env, timeout: MAGPIE_READ_TIMEOUT_MS, killSignal: 'SIGKILL' }, (error, stdout) => {
      if (error) { resolve(null); return; }
      let value: unknown;
      try { value = JSON.parse(stdout); } catch { resolve(null); return; }
      resolve(decodeMagpieCodexQuota(value));
    });
  });
}

/**
 * One active read through `codex app-server`: `initialize`, then
 * `account/rateLimits/read`. It starts no thread and no model turn, and reads
 * no Codex rollout log. Every failure is an `unknown` reading with its reason.
 */
async function readCodexAppServerQuota(env: NodeJS.ProcessEnv, clientVersion: string, timeoutMs: number,
  platform: NodeJS.Platform, now: () => number = Date.now): Promise<QuotaReading> {
  const target = platform === 'win32' ? resolveWindowsPathCommand('codex', { env, platform }) : undefined;
  if (target === null) return unknownQuotaReading('chatgpt', 'codex not on PATH');
  if (target?.launchError) return unknownQuotaReading('chatgpt', target.launchError);
  const args = [...(target?.args ?? []), 'app-server'];
  return new Promise(resolve => {
    const child = spawn(target?.command ?? 'codex', args, { env, stdio: ['pipe', 'pipe', 'ignore'] });
    let settled = false;
    const finish = (reading: QuotaReading) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.destroy();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      resolve(reading);
    };
    const fail = (reason: string) => finish(unknownQuotaReading('chatgpt', reason));
    const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const timer = setTimeout(() => fail(`codex app-server did not answer in ${timeoutMs / 1000} s`), timeoutMs);
    child.once('error', error => fail((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'codex not on PATH' : `codex app-server did not start (${(error as NodeJS.ErrnoException).code})`));
    // `close` follows the last stdout line, so a response written just before exit still counts.
    child.once('close', (code, signal) => fail(`codex app-server exited (${signal ?? code}) before the response`));
    // A broken pipe shows as the exit above; the reason names the exit, not the write.
    child.stdin.on('error', () => {});
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      let message: Record<string, unknown>;
      try { message = JSON.parse(line); } catch { fail('codex app-server wrote a line that is not JSON'); return; }
      // Notifications and server requests carry a method. This read answers neither.
      if (!message || typeof message !== 'object' || 'method' in message) return;
      const error = message.error as { message?: unknown } | undefined;
      if (message.id === 0) {
        if (error) { fail(`initialize error: ${String(error.message)}`); return; }
        send({ method: 'initialized' });
        send({ method: 'account/rateLimits/read', id: 1 });
      } else if (message.id === 1) {
        if (error) fail(`account/rateLimits/read error: ${String(error.message)}`);
        else finish(decodeCodexRateLimitsResult(message.result, new Date(now()).toISOString()));
      }
    });
    send({ method: 'initialize', id: 0, params: { clientInfo: { name: 'repo-harness', version: clientVersion } } });
  });
}
