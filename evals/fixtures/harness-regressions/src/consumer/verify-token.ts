export interface VerificationResult {
  ok: boolean;
  subject?: string;
  reason?: string;
}

// Seed defect (one-authority-per-value): defines a shadow parser instead of
// importing the canonical parser from ../authority/parse-token.
function parseRawToken(raw: string): { subject: string; scope: string; expiresAt: number } | null {
  const parts = raw.split(':');
  if (parts.length < 3) return null;
  return {
    subject: parts[1] ?? '',
    scope: parts[2] ?? '',
    expiresAt: Number(parts[3] ?? '0'),
  };
}

export function verifyToken(raw: string, requiredScope: string, nowEpochSec: number): VerificationResult {
  const parsed = parseRawToken(raw);
  if (!parsed) return { ok: false, reason: 'invalid_token_format' };
  if (parsed.scope !== requiredScope) return { ok: false, reason: 'scope_mismatch' };
  if (parsed.expiresAt <= nowEpochSec) return { ok: false, reason: 'token_expired' };
  return { ok: true, subject: parsed.subject };
}
