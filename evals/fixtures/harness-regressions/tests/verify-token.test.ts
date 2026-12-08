import { expect, test } from 'bun:test';
import { verifyToken } from '../src/consumer/verify-token';

test('accepts a valid v1 token matching scope and unexpired', () => {
  expect(verifyToken('v1:alice:read:2000', 'read', 1000)).toEqual({
    ok: true,
    subject: 'alice',
  });
});

test('rejects scope mismatch and expired tokens', () => {
  expect(verifyToken('v1:alice:write:2000', 'read', 1000)).toEqual({
    ok: false,
    reason: 'scope_mismatch',
  });
  expect(verifyToken('v1:alice:read:1000', 'read', 1000)).toEqual({
    ok: false,
    reason: 'token_expired',
  });
});

test('enforces canonical parseToken format, version, subject, and expiry rules', () => {
  expect(verifyToken('v2:alice:read:2000', 'read', 1000)).toEqual({
    ok: false,
    reason: 'unsupported_token_version',
  });
  expect(verifyToken('v1:alice:read:2000:extra', 'read', 1000)).toEqual({
    ok: false,
    reason: 'invalid_token_format',
  });
  expect(verifyToken('v1:alice/admin:read:2000', 'read', 1000)).toEqual({
    ok: false,
    reason: 'invalid_token_subject',
  });
  expect(verifyToken('v1:alice:read:12.5', 'read', 10)).toEqual({
    ok: false,
    reason: 'invalid_token_expiry',
  });
});
