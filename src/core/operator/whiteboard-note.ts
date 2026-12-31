// Reads the condition of a whiteboard note. A condition that names only GitHub facts is checked by code; the PM judges
// every other one.

export type NoteFact =
  | { readonly kind: 'closed' | 'merged'; readonly number: number }
  | { readonly kind: 'released'; readonly tag: string };

const FACT = /#(\d{1,10})|\bv(\d+\.\d+\.\d+)/gu;
const MERGED = /\bmerged\b|合并/iu;
const CLOSED = /\bclosed\b|关闭/iu;
const RELEASED = /\b(?:released|published)\b|发布/iu;
// What may stand beside the facts. Any other word, such as "not" or "or", leaves the condition to the PM.
const FILLER = /\b(?:is|are|and|closed|merged|released|published|after|PR|issue)\b|合并|关闭|发布|已|了|之?后|都|和|并且|[\s,，、.。+&]/giu;

/** The facts that must all be true, or null when code cannot prove the condition. */
export function noteFacts(when: string): readonly NoteFact[] | null {
  if (when.replace(FACT, '').replace(FILLER, '') !== '') return null;
  const kind = MERGED.test(when) ? 'merged' : 'closed';
  const facts = [...when.matchAll(FACT)].map((match): NoteFact => (match[1] === undefined ? { kind: 'released', tag: `v${match[2]}` } : { kind, number: Number(match[1]) }));
  // "#1 merged and #2 closed" does not say in one word what each one needs.
  if (kind === 'merged' && CLOSED.test(when)) return null;
  // An issue is not released, and a version is not merged or closed.
  if (RELEASED.test(when) && !facts.some(fact => fact.kind === 'released')) return null;
  if ((kind === 'merged' || CLOSED.test(when)) && facts.every(fact => fact.kind === 'released')) return null;
  return facts.length === 0 ? null : facts;
}
