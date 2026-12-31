import { isRecord } from '../evidence/is-record';
import { isPrivateBoardText, isPublicPmText, publicPmText } from '../security/public-board-text';

/** The executor asserts readback, not the shape decoder. No new source of project truth. */
export type PmInputDistillation =
  | { readonly kind: 'no_change' }
  | { readonly kind: 'verified'; readonly references: readonly string[] };

export type PmInputEffects =
  | { readonly kind: 'none' }
  | { readonly kind: 'resolved'; readonly references: readonly string[] };

/** One exact turn attempt's outcome; cleanup and evidence must not be inferred from a reply. */
export type PmInputSettlement =
  | {
    readonly state: 'completed';
    readonly reply: string;
    readonly cleanup: 'confirmed';
    readonly effects: PmInputEffects;
    readonly distillation: PmInputDistillation;
  }
  | {
    readonly state: 'unknown';
    readonly reason: string;
    readonly cleanup: 'confirmed' | 'unknown';
  };

const keys = (record: Record<string, unknown>, expected: string) => Object.keys(record).sort().join(',') === expected;
const code = /^[a-z][a-z0-9_]{0,95}$/u;
function references(item: Record<string, unknown>): readonly string[] | null {
  if (!keys(item, 'kind,references') || !Array.isArray(item.references)
    || item.references.length === 0 || item.references.length > 32
    || !item.references.every(ref => typeof ref === 'string' && ref.trim() === ref && ref.length > 0 && ref.length <= 512
      && !/[\r\n]/u.test(ref) && isPublicPmText(ref) && !isPrivateBoardText(ref))
    || new Set(item.references).size !== item.references.length) return null;
  return [...item.references];
}

/** Validate and sanitize before any durable write, including untrusted native replies. */
export function decodePmInputSettlement(value: unknown): PmInputSettlement | null {
  if (!isRecord(value)) return null;
  if (value.state === 'unknown') {
    if (!keys(value, 'cleanup,reason,state') || typeof value.reason !== 'string' || !code.test(value.reason)
      || !isPublicPmText(value.reason) || (value.cleanup !== 'unknown' && value.cleanup !== 'confirmed')) return null;
    return { state: 'unknown', reason: value.reason, cleanup: value.cleanup };
  }
  if (value.state !== 'completed' || !keys(value, 'cleanup,distillation,effects,reply,state')
    || typeof value.reply !== 'string' || value.cleanup !== 'confirmed'
    || !isRecord(value.distillation) || !isRecord(value.effects)) return null;
  const effect = value.effects;
  let effects: PmInputEffects;
  if (effect.kind === 'none' && keys(effect, 'kind')) effects = { kind: 'none' };
  else if (effect.kind === 'resolved') {
    const refs = references(effect);
    if (refs === null) return null;
    effects = { kind: 'resolved', references: refs };
  } else return null;
  const item = value.distillation;
  let distillation: PmInputDistillation;
  if (item.kind === 'no_change' && keys(item, 'kind')) distillation = { kind: 'no_change' };
  else if (item.kind === 'verified') {
    const refs = references(item);
    if (refs === null) return null;
    distillation = { kind: 'verified', references: refs };
  } else return null;
  return { state: 'completed', reply: publicPmText(value.reply), cleanup: 'confirmed', effects, distillation };
}

export const unknownPmInput = (reason: string): PmInputSettlement =>
  ({ state: 'unknown', reason, cleanup: 'unknown' });
