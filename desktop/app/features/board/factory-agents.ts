export const AGENTS = [
  { match: /^(codex|gpt)/iu, name: "Codex", art: "codex" },
  { match: /^claude/iu, name: "Claude", art: "claude" },
  { match: /^pi\b/iu, name: "Pi", art: "pi" },
  { match: /^(agy|gemini)/iu, name: "agy", art: "cat" },
  { match: /^(?:dsh|deepseek-harness)\b/iu, name: "DSH", art: "dsh" },
  { match: /^(?:xai\/)?grok\b/iu, name: "Grok", art: "grok" },
] as const;

export function platformName(agent: (typeof AGENTS)[number]) {
  return agent.art === "cat" ? "Antigravity" : agent.name;
}

/** The agent that a record names. A name without a picture stays a name; anything else is unknown. */
export function agentOf(detail: string | null) {
  if (detail === null || !/^[A-Za-z0-9][\w./-]*$/u.test(detail)) return null;
  const known = AGENTS.find((agent) => agent.match.test(detail));
  return { name: known?.name ?? detail, art: known?.art ?? null };
}
