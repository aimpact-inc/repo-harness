import { describe, expect, test } from 'bun:test';
import { checkHealth, navigationTarget, parseLoginShellOutput, parseServeUrl } from '../src/startup-contract.js';

const MARKER = 'repo-harness-desktop-env-test';

describe('parseLoginShellOutput', () => {
  test('keeps only the environment between the markers', () => {
    const stdout = `welcome from .zshrc\n${MARKER}PATH=/opt/homebrew/bin:/usr/bin\0NOTE=line one\nline two\0${MARKER}bye from .zlogout\n`;
    expect(parseLoginShellOutput(stdout, MARKER)).toEqual({ ok: true, env: { PATH: '/opt/homebrew/bin:/usr/bin', NOTE: 'line one\nline two' } });
  });

  test('waits for the closing marker', () => {
    expect(parseLoginShellOutput('welcome\n', MARKER)).toBeNull();
    expect(parseLoginShellOutput(`${MARKER}PATH=/usr/bin\0`, MARKER)).toBeNull();
  });

  test('rejects an entry without a name', () => {
    expect(parseLoginShellOutput(`${MARKER}PATH=/usr/bin\0=orphan\0${MARKER}`, MARKER)).toEqual({ ok: false, code: 'login_shell_output_invalid' });
  });
});

describe('parseServeUrl', () => {
  test('accepts the loopback URL line', () => {
    expect(parseServeUrl('http://127.0.0.1:64694')).toBe('http://127.0.0.1:64694');
  });

  test('rejects a refusal line, another host, a path and an out-of-range port', () => {
    for (const line of [
      'install_plugin_unavailable: repo-harness operator needs the operator plugin: the operator plugin is not selected; run: repo-harness install',
      'http://localhost:64694',
      'http://127.0.0.1:64694/',
      'http://127.0.0.1:70000',
    ]) expect(parseServeUrl(line)).toBeNull();
  });
});

describe('navigationTarget', () => {
  const origin = 'http://127.0.0.1:64694';

  test('keeps server paths and fragments in the window', () => {
    expect(navigationTarget(`${origin}/console?tab=tasks#active`, origin)).toBe('server');
  });

  test('sends other http(s) origins to the browser', () => {
    for (const url of ['https://example.com', 'http://127.0.0.1:64695', 'http://localhost:64694', 'https://127.0.0.1:64694', 'http://127.0.0.1:64694@evil.test']) {
      expect(navigationTarget(url, origin)).toBe('external');
    }
  });

  test('denies malformed URLs and non-http(s) schemes, including same-origin blobs', () => {
    for (const url of ['invalid URL', 'file:///tmp/page.html', 'javascript:alert(1)', 'data:text/html,hello', 'about:blank', `blob:${origin}/id`]) {
      expect(navigationTarget(url, origin)).toBe('deny');
    }
  });
});

describe('checkHealth', () => {
  const health = { ok: true, service: 'repo-harness-operator' };

  test('accepts protocol 2 with the server version', () => {
    expect(checkHealth({ ...health, protocol: 2, version: '0.26.6' })).toEqual({ kind: 'supported', version: '0.26.6' });
  });

  test('refuses an older protocol 1 server without a version', () => {
    expect(checkHealth({ ...health, protocol: 1 })).toEqual({ kind: 'server_older', protocol: 1, version: null });
  });

  test('refuses a newer protocol', () => {
    expect(checkHealth({ ...health, protocol: 3, version: '0.30.0' })).toEqual({ kind: 'server_newer', protocol: 3, version: '0.30.0' });
  });

  test('rejects another service and a protocol 2 answer without a version', () => {
    expect(checkHealth({ ok: true, service: 'other', protocol: 2, version: '1.0.0' })).toEqual({ kind: 'invalid' });
    expect(checkHealth({ ...health, protocol: 2 })).toEqual({ kind: 'invalid' });
  });
});
