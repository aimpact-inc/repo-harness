import { Command } from 'commander';
import { declareCommandEnvironment } from '../installer/command-environment';
import { formatQuotaReport } from '../../core/board/seats-dispatch/quota';
import { readQuotaReport } from '../../effects/board/quota';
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
    });
}
