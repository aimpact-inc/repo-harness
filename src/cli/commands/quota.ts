import { Command } from 'commander';
import { declareCommandEnvironment } from '../installer/command-environment';
import { formatQuotaReport } from '../../core/board/seats-dispatch/quota';
import { PI_GOOGLE_AI_ULTRA_PROVIDER } from '../../core/board/google-ai-ultra-models';
import { clearGoogleAiUltraExhaustionMark, readQuotaReport, writeGoogleAiUltraExhaustionMark } from '../../effects/board/quota';
import { formatSeatModes, formatSeatRoutes, seatAccountQuotas } from '../../core/board/seats-dispatch/seat-routing';
import { readSeatsConfiguration } from '../../effects/board/seats-dispatch/seats-configuration';

/** Exit 0 when the read completes: a failed source is an `unknown` account with its reason, so the coordinator sees each account. */
export function buildQuotaCommand(): Command {
  return declareCommandEnvironment(new Command('quota'), 'local')
    .description('Read the rate-limit windows of each provider account and classify them for dispatch')
    .option('--json', 'Print the readings and states as one JSON line')
    .action(async (options: { json?: boolean }) => {
      // The section is read once: its exhaustion line classifies the windows, and its thresholds route them (#2909).
      const seatsConfiguration = readSeatsConfiguration(process.env);
      const { seats, overrides, enabled_runtimes, unavailable_defaults } = seatsConfiguration;
      const report = await readQuotaReport(process.env, seats.routing.exhausted_at_or_above_used, { seatsConfiguration });
      if (options.json) {
        console.log(JSON.stringify(report));
        return;
      }
      const quota = seatAccountQuotas(report.accounts, seats.routing);
      console.log(`${formatQuotaReport(report)}\n${formatSeatModes(seats, quota)}\n${formatSeatRoutes(seats, quota, overrides, enabled_runtimes, undefined, unavailable_defaults)}`);
    })
    .addCommand(buildQuotaExhaustedCommand());
}

/** An absolute instant: the operator must give the offset, so a local clock cannot shift the reset. */
const UNTIL_INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,3})?)?(Z|[+-]\d\d:\d\d)$/;

/**
 * Google, Pi and OAR give no typed allowance reading or exhaustion signal (#4264). The operator marks the pool used up
 * until its reset; routing then skips its seats, and the mark expires by itself at that instant.
 */
function buildQuotaExhaustedCommand(): Command {
  return new Command('exhausted')
    .description(`Mark the ${PI_GOOGLE_AI_ULTRA_PROVIDER} allowance used up until its reset, so routing skips its seats`)
    .argument('<provider>', `Pi provider; only ${PI_GOOGLE_AI_ULTRA_PROVIDER}`)
    .option('--until <instant>', 'Reset instant with offset, for example 2027-01-01T00:00:00+08:00 (at most 31 days ahead)')
    .option('--clear', 'Remove the mark before its reset')
    .addHelpText('after', '\nWithout a known reset time, add the provider to seats.routing.unavailable_pi_providers instead.')
    .action((provider: string, options: { until?: string; clear?: boolean }) => {
      const fail = (message: string): void => {
        process.stderr.write(`rh quota exhausted: ${message}\n`);
        process.exitCode = 2;
      };
      if (provider !== PI_GOOGLE_AI_ULTRA_PROVIDER) return fail(`provider must be ${PI_GOOGLE_AI_ULTRA_PROVIDER}`);
      if ((options.until === undefined) === (options.clear !== true)) return fail('give exactly one of --until or --clear');
      if (options.clear === true) {
        console.log(clearGoogleAiUltraExhaustionMark() ? `${provider}: mark removed` : `${provider}: no mark`);
        return;
      }
      const until = options.until as string;
      const resetsMs = UNTIL_INSTANT.test(until) ? Date.parse(until) : Number.NaN;
      if (!Number.isFinite(resetsMs)) return fail('--until must be an ISO 8601 instant with Z or an offset');
      let mark;
      try { mark = writeGoogleAiUltraExhaustionMark(new Date(resetsMs)); }
      catch (error) { return fail((error as Error).message); }
      console.log(`${provider}: used up until ${mark.resets_at}; routing skips its seats until then`);
    });
}
