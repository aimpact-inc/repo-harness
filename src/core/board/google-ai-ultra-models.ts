export const PI_GOOGLE_AI_ULTRA_PROVIDER = 'google-ai-ultra';
export const PI_GOOGLE_AI_ULTRA_PREFIX = `${PI_GOOGLE_AI_ULTRA_PROVIDER}/`;
export const PI_GOOGLE_AI_ULTRA_LOGIN_COMMAND = `pi auth login ${PI_GOOGLE_AI_ULTRA_PROVIDER}`;

// Model IDs of the google-ai-ultra provider that Pi ships.
export const PI_GOOGLE_AI_ULTRA_MODELS = {
  neon: `${PI_GOOGLE_AI_ULTRA_PREFIX}gemini-4-neon`,
  carbon: `${PI_GOOGLE_AI_ULTRA_PREFIX}gemini-4-carbon`,
  helium: `${PI_GOOGLE_AI_ULTRA_PREFIX}gemini-helium`,
  hydrogen: `${PI_GOOGLE_AI_ULTRA_PREFIX}gemini-4-hydrogen`,
  flashLite: `${PI_GOOGLE_AI_ULTRA_PREFIX}gemini-3.5-flash-lite`,
} as const;
