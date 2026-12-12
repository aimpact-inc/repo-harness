export function stripWrappingQuotes(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1).trim();
  }
  return value;
}

export function markdownHeader(content: string, label: string): string | null {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = content.match(new RegExp(`^> \\*\\*${escaped}\\*\\*:\\s*(.+?)\\s*$`, 'mi'));
  return match ? stripWrappingQuotes(match[1].replace(/^`|`$/g, '').trim()) : null;
}

export function globMatch(text: string, pattern: string): boolean {
  let regexSource = '';
  for (const ch of pattern) {
    if (ch === '*') regexSource += '.*';
    else if (ch === '?') regexSource += '.';
    else regexSource += ch.replace(/[.*+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${regexSource}$`).test(text);
}
