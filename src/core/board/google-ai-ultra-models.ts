export const PI_GOOGLE_AI_ULTRA_PROVIDER = 'google-ai-ultra';
export const PI_GOOGLE_AI_ULTRA_PREFIX = `${PI_GOOGLE_AI_ULTRA_PROVIDER}/`;
export const PI_GOOGLE_AI_ULTRA_LOGIN_COMMAND = `pi auth login ${PI_GOOGLE_AI_ULTRA_PROVIDER}`;
/** Pi 1.9.0 is the first release that ships the provider. */
export const PI_GOOGLE_AI_ULTRA_MIN_VERSION = '1.9.0';

// Model IDs of the google-ai-ultra provider that Pi ships.
export const PI_GOOGLE_AI_ULTRA_MODELS = {
  neon: `${PI_GOOGLE_AI_ULTRA_PREFIX}gemini-4-neon`,
  carbon: `${PI_GOOGLE_AI_ULTRA_PREFIX}gemini-4-carbon`,
  hydrogen: `${PI_GOOGLE_AI_ULTRA_PREFIX}gemini-4-hydrogen`,
  flashLite: `${PI_GOOGLE_AI_ULTRA_PREFIX}gemini-3.5-flash-lite`,
} as const;
