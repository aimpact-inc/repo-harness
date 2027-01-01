import { describe, expect, test } from 'bun:test';
import { decodeMachinesReport, MACHINES_PROTOCOL, usedMemoryFromMeminfo, usedMemoryFromVmStat } from '../../src/core/operator/machines';

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               68112.
Pages active:                           1100000.
Pages inactive:                         1090000.
Pages speculative:                         2000.
Pages throttled:                              0.
Pages wired down:                        700000.
Pages purgeable:                          20000.
"Translation faults":                9000000000.
Pages copy-on-write:                  300000000.
File-backed pages:                       340000.
Anonymous pages:                        1720000.
Pages stored in compressor:             4000000.
Pages occupied by compressor:           1300000.
`;

describe('machines report', () => {
  test('memory in use leaves out the cached files of macOS and Linux', () => {
    expect(usedMemoryFromVmStat(VM_STAT)).toBe((1_720_000 - 20_000 + 700_000 + 1_300_000) * 16_384);
    expect(usedMemoryFromVmStat(VM_STAT.replace(/^Anonymous.*$/mu, ''))).toBeNull();
    expect(usedMemoryFromMeminfo('MemTotal:       1000 kB\nMemFree:         100 kB\nMemAvailable:    600 kB\n')).toBe(400 * 1024);
    expect(usedMemoryFromMeminfo('MemTotal:       1000 kB\n')).toBeNull();
  });

  test('the decoder takes the two Herdr forms and refuses an unknown field, state or share', () => {
    const machine = { name: 'box', host: 'build-box', state: 'needs_login', version: '0.1.23', since: '2027-01-01T00:00:00.000Z', seats: 0 };
    const local = { host: 'studio', cpu: null, cores: 8, cpu_percent: 45, memory: { used_bytes: 1, total_bytes: 2 }, disk: null, seats: 1 };
    const report = { protocol: MACHINES_PROTOCOL, read_at: '2027-01-01T00:00:00.000Z', local, herdr: { state: 'ready', machines: [machine] } };
    expect(decodeMachinesReport(report) as unknown).toBe(report);
    expect(() => decodeMachinesReport({ ...report, herdr: { state: 'missing' } })).not.toThrow();
    for (const invalid of [
      { ...report, extra: 1 },
      { ...report, herdr: { state: 'gone' } },
      { ...report, herdr: { state: 'ready', machines: [{ ...machine, state: 'asleep' }] } },
      // How a machine is reached can hold a secret, so the report has no field for it.
      { ...report, herdr: { state: 'ready', machines: [{ ...machine, target: 'user@host' }] } },
      { ...report, local: { ...local, cpu_percent: 101 } },
      { ...report, local: { ...local, memory: { used_bytes: 3, total_bytes: 2 } } },
    ]) expect(() => decodeMachinesReport(invalid)).toThrow();
  });
});
