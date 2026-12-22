import { PI_CODEX_MODEL_PREFIX } from '../../core/board/seat-model-ids';

export const MAGPIE_BASE_URL = 'http://127.0.0.1:3425/v1';
export const MAGPIE_PORT = Number(new URL(MAGPIE_BASE_URL).port);
/** The pi provider name of magpie: the first segment of the `magpie/codex/` seat model prefix. */
export const MAGPIE_PROVIDER = PI_CODEX_MODEL_PREFIX.slice(0, PI_CODEX_MODEL_PREFIX.indexOf('/'));
