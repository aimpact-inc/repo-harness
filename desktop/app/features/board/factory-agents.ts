export const AGENTS = [
  { match: /^claude/iu, name: "Claude", art: "claude" },
  { match: /^(codex|gpt)/iu, name: "Codex", art: "codex" },
  { match: /^pi\b/iu, name: "Pi", art: "pi" },
  { match: /^(agy|gemini)/iu, name: "agy", art: "cat" },
] as const;

/** The agent that a record names. A name without a picture stays a name; anything else is unknown. */
export function agentOf(detail: string | null) {
  if (detail === null || !/^[A-Za-z0-9][\w./-]*$/u.test(detail)) return null;
  const known = AGENTS.find((agent) => agent.match.test(detail));
  return { name: known?.name ?? detail, art: known?.art ?? null };
}
