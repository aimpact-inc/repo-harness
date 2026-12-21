import { isOperatorMessageKey, t, type OperatorMessageKey } from "../i18n";

const COMMON: Readonly<Record<string, OperatorMessageKey>> = {
  audit_unavailable: "write.refused.audit",
  busy: "write.refused.busy",
  network_error: "write.refused.unreachable",
  server_unavailable: "write.refused.unreachable",
};

/**
 * The page's own words for a refusal of the local service. The text of the service names parts that the owner does not
 * know, so no page shows it. `own` holds the codes that only one page can get.
 */
export function refusalText(code: string, own: Readonly<Record<string, OperatorMessageKey>> = {}): string {
  return t(own[code] ?? COMMON[code] ?? "write.refused.other");
}

/** What happened and the next step, for a refused setting. */
export function settingRefusalText(code: string): string {
  const words = [`settings.error.${code}`, `language.error.${code}`]
    .flatMap((group) => [`${group}.message`, `${group}.action`])
    .filter(isOperatorMessageKey);
  return words.length > 0 ? words.map((key) => t(key)).join(" ") : refusalText(code);
}
