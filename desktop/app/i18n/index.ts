import { signal, Storage } from "nsh";
import { addTranslations, setLocale as setNativeLocale } from "nsh/i18n";
import * as task from "./task";
import * as shell from "./shell";
import * as board from "./board";
import * as repositories from "./repositories";
import * as architecture from "./architecture";
import * as architectureHistory from "./architecture-history";
import * as direction from "./direction";
import * as docs from "./docs";
import * as featureTree from "./feature-tree";
import * as pmChat from "./pm-chat";
import * as tools from "./tools";
import * as setup from "./setup";
import * as home from "./home";
import * as skills from "./skills";
import * as settings from "./settings";
import * as bots from "./bots";
import * as environmentChat from "./environment-chat";
import * as pages from "./pages";
import * as questions from "./questions";
import * as consoleViews from "./console";
import * as conversation from "./conversation";

export type OperatorLocale = "en" | "zh";

export const DEFAULT_OPERATOR_LOCALE: OperatorLocale = "en";
export const OPERATOR_LOCALE_STORAGE_KEY = "repo-harness:operator-locale";

const en = {
  ...task.en,
  ...shell.en,
  ...board.en,
  ...repositories.en,
  ...architecture.en,
  ...architectureHistory.en,
  ...direction.en,
  ...featureTree.en,
  ...pmChat.en,
  ...docs.en,
  ...tools.en,
  ...setup.en,
  ...home.en,
  ...skills.en,
  ...settings.en,
  ...bots.en,
  ...environmentChat.en,
  ...pages.en,
  ...questions.en,
  ...consoleViews.en,
  ...conversation.en,
};

export type OperatorMessageKey = keyof typeof en;
export type OperatorMessageParams = Readonly<Record<string, string | number>>;
export type OperatorTranslate = (key: OperatorMessageKey, params?: OperatorMessageParams) => string;

const zh: Readonly<Record<OperatorMessageKey, string>> = {
  ...task.zh,
  ...shell.zh,
  ...board.zh,
  ...repositories.zh,
  ...architecture.zh,
  ...architectureHistory.zh,
  ...direction.zh,
  ...featureTree.zh,
  ...pmChat.zh,
  ...docs.zh,
  ...tools.zh,
  ...setup.zh,
  ...home.zh,
  ...skills.zh,
  ...settings.zh,
  ...bots.zh,
  ...environmentChat.zh,
  ...pages.zh,
  ...questions.zh,
  ...consoleViews.zh,
  ...conversation.zh,
};

const dictionaries: Readonly<Record<OperatorLocale, Readonly<Record<OperatorMessageKey, string>>>> = {
  en,
  zh,
};

function toNshDictionary(dict: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(dict)) {
    out[k] = v.replaceAll(/\{(\w+)\}/gu, "%{$1}");
  }
  return out;
}

addTranslations({
  en: toNshDictionary(en),
  "zh-CN": toNshDictionary(zh),
});

const _locale = signal<OperatorLocale>(DEFAULT_OPERATOR_LOCALE);

export function isOperatorLocale(value: unknown): value is OperatorLocale {
  return value === "en" || value === "zh";
}

export function isOperatorMessageKey(value: string): value is OperatorMessageKey {
  return Object.hasOwn(en, value);
}

export function localeFromSystemLanguage(language: string | null | undefined): OperatorLocale | null {
  if (typeof language !== "string") return null;
  const primary = language.trim().toLowerCase().split("-")[0];
  if (primary === "zh") return "zh";
  if (primary === "en") return "en";
  return null;
}

export function operatorLocale(): OperatorLocale {
  return _locale();
}

export function setOperatorLocale(next: OperatorLocale): void {
  _locale.set(next);
  setNativeLocale(next === "zh" ? "zh-CN" : "en");
  void Storage.setItem(OPERATOR_LOCALE_STORAGE_KEY, next).catch(() => {
    // Keep in-memory locale when storage is unavailable.
  });
}

export function toggleOperatorLocale(): OperatorLocale {
  const next: OperatorLocale = _locale() === "en" ? "zh" : "en";
  setOperatorLocale(next);
  return next;
}

export async function hydrateOperatorLocale(systemLanguage?: string | null): Promise<void> {
  try {
    const stored = await Storage.getItem(OPERATOR_LOCALE_STORAGE_KEY);
    if (isOperatorLocale(stored)) {
      _locale.set(stored);
      setNativeLocale(stored === "zh" ? "zh-CN" : "en");
      return;
    }
  } catch {
    // Ignore storage read failure.
  }
  const inferred = localeFromSystemLanguage(systemLanguage);
  if (inferred) {
    _locale.set(inferred);
    setNativeLocale(inferred === "zh" ? "zh-CN" : "en");
  }
}

export function translate(
  locale: OperatorLocale,
  key: OperatorMessageKey,
  params?: OperatorMessageParams,
): string {
  const template = dictionaries[locale][key];
  if (!params) return template;
  return template.replaceAll(/\{(\w+)\}/gu, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}

/** Reactive translation reader: subscribing closures re-evaluate on locale changes. */
export function t(key: OperatorMessageKey, params?: OperatorMessageParams): string {
  return translate(_locale(), key, params);
}

export interface RelativeAge {
  readonly key: Extract<OperatorMessageKey, `age.${string}`>;
  readonly count: number;
}

export function relativeAge(observedAt: string, now: number): RelativeAge | null {
  const observed = Date.parse(observedAt);
  if (Number.isNaN(observed)) return null;
  const seconds = Math.max(0, Math.floor((now - observed) / 1000));
  if (seconds < 60) return { key: "age.seconds", count: seconds };
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return { key: "age.minutes", count: minutes };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { key: "age.hours", count: hours };
  return { key: "age.days", count: Math.floor(hours / 24) };
}

export function formatRelativeAge(
  observedAt: string,
  now: number,
  translateFn: OperatorTranslate = t,
): string {
  const age = relativeAge(observedAt, now);
  if (!age) return translateFn("status.observedUnknown");
  return translateFn("status.observedAgo", { age: translateFn(age.key, { count: age.count }) });
}
