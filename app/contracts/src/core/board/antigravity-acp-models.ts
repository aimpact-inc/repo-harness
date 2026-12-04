export const PI_ANTIGRAVITY_ACP_PREFIX = 'antigravity-acp/';
export const PI_ANTIGRAVITY_BINDING_IDLE_MS_ENV = 'PI_ANTIGRAVITY_BINDING_IDLE_MS';
export const PI_ANTIGRAVITY_SEAT_BINDING_IDLE_MS = 1_800_000;

export function isPiAntigravityAcpModel(model: string | null | undefined): boolean {
  return typeof model === 'string' && model.startsWith(PI_ANTIGRAVITY_ACP_PREFIX);
}

// Model IDs from pi-antigravity-acp-provider's catalog.
export const PI_ANTIGRAVITY_ACP_MODELS = {
  neon: `${PI_ANTIGRAVITY_ACP_PREFIX}gemini-4-neon`,
  carbon: `${PI_ANTIGRAVITY_ACP_PREFIX}gemini-4-carbon`,
  argon: `${PI_ANTIGRAVITY_ACP_PREFIX}gemini-4-argon`,
  hydrogen: `${PI_ANTIGRAVITY_ACP_PREFIX}gemini-4-hydrogen`,
  flash: `${PI_ANTIGRAVITY_ACP_PREFIX}gemini-3.8-flash`,
} as const;
