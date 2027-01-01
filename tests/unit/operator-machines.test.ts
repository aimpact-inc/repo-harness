import { describe, expect, test } from 'bun:test';
import { decodeMachineLoadAnswer, decodeMachinesReport, MACHINE_LOAD_PROTOCOL, machineNameOf, MACHINES_PROTOCOL } from '../../src/core/operator/machines';
import { decodePosixLoad, decodeWindowsLoad, memoryFromMeminfo, usedMemoryFromVmStat } from '../../src/core/terminal/machine-load';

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

const MEMINFO = 'MemTotal:       1000 kB\nMemFree:         100 kB\nMemAvailable:    600 kB\n';

describe('machines report', () => {
  test('memory in use leaves out the cached files of macOS and Linux', () => {
    expect(usedMemoryFromVmStat(VM_STAT)).toBe((1_720_000 - 20_000 + 700_000 + 1_300_000) * 16_384);
    expect(usedMemoryFromVmStat(VM_STAT.replace(/^Anonymous.*$/mu, ''))).toBeNull();
    expect(memoryFromMeminfo(MEMINFO)).toEqual({ total_bytes: 1000 * 1024, used_bytes: 400 * 1024 });
    expect(memoryFromMeminfo('MemTotal:       1000 kB\n')).toBeNull();
  });

  test('each system gives the same four fields, and a field that it does not give is null', () => {
    const disk = (row: string) => `${row}\n`;
    const darwin = `system darwin\ncores 16\nmemory 68719476736\n${VM_STAT}CPU usage: 2.0% user, 3.0% sys, 95.0% idle \nCPU usage: 30.12% user, 14.88% sys, 55.0% idle \n`;
    expect(decodePosixLoad(darwin + disk('/dev/disk3s5   1000 400 300    58%    /System/Volumes/Data'))).toEqual({
      cores: 16, cpu_percent: 45,
      memory: { total_bytes: 68_719_476_736, used_bytes: 3_700_000 * 16_384 },
      disk: { total_bytes: 1000 * 1024, used_bytes: 700 * 1024 },
    });
    // `top` gave one sample only, and that one counts from the start of the system.
    expect(decodePosixLoad('system darwin\ncores 8\nCPU usage: 2.0% user, 3.0% sys, 95.0% idle\n')).toEqual({ cores: 8, cpu_percent: null, memory: null, disk: null });
    expect(decodePosixLoad(`system linux\ncores 4\n${MEMINFO}cpu  100 0 100 800 0 0 0 0 0 0\ncpu  150 0 110 830 10 0 0 0 0 0\n${disk('/dev/vda 2000 500 1500 25% /')}`)).toEqual({
      cores: 4, cpu_percent: 60,
      memory: { total_bytes: 1000 * 1024, used_bytes: 400 * 1024 },
      disk: { total_bytes: 2000 * 1024, used_bytes: 500 * 1024 },
    });
    // Git for Windows has a `sh`, and its output has no system line.
    expect(decodePosixLoad('')).toBeNull();
    expect(decodeWindowsLoad('system windows,8,71,1000,400,5000,2000\r\n')).toEqual({
      cores: 8, cpu_percent: 71, memory: { total_bytes: 1000 * 1024, used_bytes: 600 * 1024 }, disk: { total_bytes: 5000, used_bytes: 3000 },
    });
    expect(decodeWindowsLoad('system windows,8,,1000,400,,\r\n')).toMatchObject({ cores: 8, cpu_percent: null, disk: null });
    expect(decodeWindowsLoad('Get-CimInstance : Access denied')).toBeNull();
  });

  test('the decoder takes the two Herdr forms and refuses an unknown field, state or share', () => {
    const machine = { name: 'box', host: 'build-box', state: 'needs_login', version: '0.1.23', since: '2027-01-01T00:00:00.000Z', seats: 0, load: null };
    const local = { host: 'studio', cpu: null, cores: 8, cpu_percent: 45, memory: { used_bytes: 1, total_bytes: 2 }, disk: null, seats: 1 };
    const report = { protocol: MACHINES_PROTOCOL, read_at: '2027-01-01T00:00:00.000Z', local, herdr: { state: 'ready', machines: [machine] } };
    expect(decodeMachinesReport(report) as unknown).toBe(report);
    expect(() => decodeMachinesReport({ ...report, herdr: { state: 'missing' } })).not.toThrow();
    const reading = { cores: 8, cpu_percent: 1, memory: null, disk: null, read_at: '2027-01-01T00:00:00.000Z' };
    expect(() => decodeMachinesReport({ ...report, herdr: { state: 'ready', machines: [{ ...machine, load: reading }] } })).not.toThrow();
    const answer = { protocol: MACHINE_LOAD_PROTOCOL, name: 'box', reading };
    expect(decodeMachineLoadAnswer(answer) as unknown).toBe(answer);
    expect(() => decodeMachineLoadAnswer({ ...answer, reading: null })).not.toThrow();
    expect(() => decodeMachineLoadAnswer({ ...answer, reading: { ...reading, cpu_percent: -1 } })).toThrow();
    expect([machineNameOf('mac-pro'), machineNameOf('box%3Brm'), machineNameOf('-x')]).toEqual(['mac-pro', null, null]);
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
