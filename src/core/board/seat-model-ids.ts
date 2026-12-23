// Model ids that the seat contract, the model catalog and the launch paths share. This file imports only constants, so the
// seat contract can read the catalog.

/** A Pi seat on this model prefix runs a Codex-range GPT model through magpie: it draws on the same ChatGPT account as a Codex seat. */
export const PI_CODEX_MODEL_PREFIX = 'magpie/codex/';
export const ASTRA_MODEL = 'gpt-6.3-astra';
export const PI_ASTRA_MODEL = `${PI_CODEX_MODEL_PREFIX}${ASTRA_MODEL}`;

/** The Codex models that rh no longer launches, each with the current model in its place. */
const RETIRED_CODEX_MODELS = { 'gpt-6.1-terra': ASTRA_MODEL, 'gpt-6.2-sol': ASTRA_MODEL } as const;
/**
 * Each retired seat model with its replacement, on the native and the Pi route. A read of a stored seat refuses the retired
 * model, and `rh update` writes the replacement. Historical claims can still show the retired ids.
 */
export const RETIRED_SEAT_MODELS: ReadonlyMap<string, string> = new Map(Object.entries(RETIRED_CODEX_MODELS)
  .flatMap(([model, current]) => [[model, current], [`${PI_CODEX_MODEL_PREFIX}${model}`, `${PI_CODEX_MODEL_PREFIX}${current}`]] as const));

export const isRetiredSeatModel = (model: string | null | undefined): boolean => typeof model === 'string' && RETIRED_SEAT_MODELS.has(model);

export const AGY_OPUS_HIGH_MODEL = 'claude-opus-5-5-high';
export const AGY_NEON_XHIGH_MODEL = 'gemini-4-neon-xhigh';
export const AGY_HELIUM_XHIGH_MODEL = 'gemini-helium-xhigh';
export const MAGPIE_DEEPSEEK_FLASH_MODEL = 'magpie/group/deepseek-v4.1-flash';
export const GLM_FLASH_MODEL = 'zai/glm-5.3-flash';

export const EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/** The agy CLI carries the effort at the end of the model id: `gemini-4-neon-high` is the model `gemini-4-neon` at `high`. */
export function splitAgyModel(model: string): { readonly model: string; readonly effort: string | null } {
  const at = model.lastIndexOf('-');
  const effort = model.slice(at + 1);
  return at > 0 && EFFORT_LEVELS.includes(effort) ? { model: model.slice(0, at), effort } : { model, effort: null };
}
