/**
 * The languages that an agent can report in. The Global Working Rules block,
 * the `--report-language` flag, the operator route and the desktop menu read
 * this table. `english` is the word in the rendered instruction: changing it
 * invalidates every block that recorded the language, so only add rows.
 * `scripts/check-released-managed-values.ts` parses the rows of a release, one
 * row on one line.
 */
export const REPORTING_LANGUAGES = [
  { id: 'en', name: 'English', english: 'English' },
  { id: 'zh-CN', name: '简体中文', english: 'Chinese' },
  { id: 'zh-TW', name: '繁體中文', english: 'Traditional Chinese' },
  { id: 'ja', name: '日本語', english: 'Japanese' },
  { id: 'ko', name: '한국어', english: 'Korean' },
  { id: 'es', name: 'Español', english: 'Spanish' },
  { id: 'fr', name: 'Français', english: 'French' },
  { id: 'de', name: 'Deutsch', english: 'German' },
  { id: 'pt-BR', name: 'Português (Brasil)', english: 'Brazilian Portuguese' },
  { id: 'it', name: 'Italiano', english: 'Italian' },
  { id: 'ru', name: 'Русский', english: 'Russian' },
  { id: 'tr', name: 'Türkçe', english: 'Turkish' },
  { id: 'vi', name: 'Tiếng Việt', english: 'Vietnamese' },
  { id: 'id', name: 'Bahasa Indonesia', english: 'Indonesian' },
  { id: 'hi', name: 'हिन्दी', english: 'Hindi' },
  { id: 'ar', name: 'العربية', english: 'Arabic' },
] as const;

/** `follow` reports in the language that the user writes in. */
export type ReportingPreset = 'follow' | (typeof REPORTING_LANGUAGES)[number]['id'];
export const REPORTING_PRESETS: readonly ReportingPreset[] = ['follow', ...REPORTING_LANGUAGES.map(({ id }) => id)];
