import { describe, expect, test } from 'bun:test';
import { VERSION } from '@earendil-works/pi-coding-agent';
import { MIN_PI_VERSION, piVersionSupported, probePiCapability } from '../src/pi/compat';

describe('Pi host capability', () => {
  test.each([
    ['1.3.9', false], ['1.5.2', false], ['1.8.9', false], ['1.9.0', true], ['1.9.0-rc.1', false], ['2.0.0', true], ['garbage', false],
  ] as const)('version %s follows the minimum policy', (version, supported) => {
    expect(piVersionSupported(version)).toBe(supported);
  });

  test('uses version metadata without loading private SDK modules', () => {
    expect(MIN_PI_VERSION).toBe('1.9.0');
    expect(probePiCapability(VERSION)).toEqual({ state: 'ready' });
    expect(probePiCapability('1.3.9')).toEqual({ state: 'unavailable', code: 'PI_HOST_UNSUPPORTED_VERSION' });
  });
});
