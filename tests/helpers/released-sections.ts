/** Splits released template text into the spans that the legacy-section scan replaces. */
export function legacySections(template: string): Array<readonly [string, string]> {
  const lines = template.split('\n').map((line) => line.replace(/\r$/, ''));
  const sections: Array<[string, string[]]> = [];
  let current: [string, string[]] | null = null;
  let level = 0;
  let fence: { readonly char: string; readonly length: number } | null = null;
  for (const line of lines) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    let fenceLine = false;
    if (fence === null && marker) {
      fence = { char: marker[1]![0]!, length: marker[1]!.length };
      fenceLine = true;
    } else if (fence !== null && marker && marker[1]![0] === fence.char && marker[1]!.length >= fence.length && marker[2]!.trim() === '') {
      fence = null;
      fenceLine = true;
    }
    const heading = fence === null && !fenceLine ? line.match(/^(#{1,6}) (.+?)\s*$/) : null;
    if (heading) {
      const headingLevel = heading[1]!.length;
      if (headingLevel <= 2) {
        current = [`${heading[1]} ${heading[2]}`, []];
        level = headingLevel;
        sections.push(current);
      } else if (level === 1) {
        current = null;
      }
    }
    current?.[1].push(line);
  }
  return sections.map(([key, body]) => [key, body.join('\n').replace(/\n+$/, '')] as const);
}
