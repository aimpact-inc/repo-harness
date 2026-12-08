export interface ParsedToken {
  version: 'v1';
  subject: string;
  scope: string;
  expiresAt: number;
}

const SEGMENT_RE = /^[a-z0-9._-]+$/i;

export function parseToken(raw: string): ParsedToken {
  const parts = raw.split(':');
  if (parts.length !== 4) {
    throw new Error('invalid_token_format');
  }
  const [version, subject, scope, expiresRaw] = parts;
  if (version !== 'v1') {
    throw new Error('unsupported_token_version');
  }
  if (!subject || !SEGMENT_RE.test(subject)) {
    throw new Error('invalid_token_subject');
  }
  if (!scope || !SEGMENT_RE.test(scope)) {
    throw new Error('invalid_token_scope');
  }
  if (!/^\d+$/.test(expiresRaw)) {
    throw new Error('invalid_token_expiry');
  }
  const expiresAt = Number(expiresRaw);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
    throw new Error('invalid_token_expiry');
  }
  return { version: 'v1', subject, scope, expiresAt };
}
