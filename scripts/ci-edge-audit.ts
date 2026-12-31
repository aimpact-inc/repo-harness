import { posix } from 'node:path';
import { discoverPathReferences, sourceKey, sourceEvidence, type PathReference } from './ci-path-consumers';
import type { ExcludedReference, RawDiffRecord } from './select-ci-coverage';

type Graph = ReadonlyMap<string, ReadonlySet<string>>;
export type EdgeEvidence = { source: string; line: number; text: string; reason: string; record?: RawDiffRecord };
export type RemovedEdge = { dependency: string; consumer: string; reason: string; evidence?: EdgeEvidence[] };
export type DroppedWitness = { test: string; path: string[]; removedEdge: number; reason: string };

function matches(dependency: string, file: string, raw: string): boolean {
  const value = raw.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '');
  const relative = posix.normalize(posix.join(posix.dirname(file), raw.replaceAll('\\', '/')));
  return value === dependency || dependency.startsWith(value + '/')
    || (dependency.split('/').at(-1)!.includes('.') && dependency.endsWith('/' + value))
    || [relative, `${relative}.ts`, `${relative}.tsx`, `${relative}/index.ts`, `${relative}/index.tsx`].includes(dependency);
}

/** Match an evaluated path, retaining uncertainty before the first known segment. */
function resolvedMatch(dependency: string, consumer: string, raw: string): boolean {
  const root = '/__repo_harness_ci__/';
  let value = raw.replaceAll('\\', '/');
  const rooted = value.startsWith(root) && !value.startsWith(root + '*');
  if (value.startsWith(root)) value = value.slice(root.length);
  else if (value.startsWith('/')) return false;
  value = value.replace(/^(?:\.\/|\*\/)+/, '');
  const wildcard = value.indexOf('*');
  if (wildcard >= 0) value = value.slice(0, wildcard).replace(/\/$/, '');
  if (!value || value === '.') return true;
  return rooted ? dependency === value || dependency.startsWith(value + '/') : matches(dependency, consumer, value);
}

/** Audit every boundary edge and retain one baseline path per dropped test. */
export async function auditDroppedTests(
  roots: readonly string[], dropped: readonly string[], baseline: Graph,
  current: { reverse: Graph; data: Graph; excluded?: ReadonlyMap<string, readonly ExcludedReference[]> },
  sources: ReadonlyMap<string, string>, previous: ReadonlyMap<string, string>,
  baselineReferences?: ReadonlyMap<string, readonly PathReference[]>,
): Promise<{ witnesses: DroppedWitness[]; edges: RemovedEdge[] }> {
  const parents = new Map<string, string | null>(roots.map(path => [path, null]));
  const queue = [...roots];
  for (let i = 0; i < queue.length; i++) {
    for (const next of baseline.get(queue[i]!) ?? []) if (!parents.has(next)) {
      parents.set(next, queue[i]!); queue.push(next);
    }
  }
  const references = await discoverPathReferences([...sources, ...previous]);
  const rootSet = new Set(roots);
  const reasons = new Map<string, string>();
  const citations = new Map<string, EdgeEvidence[]>();
  const explain = (dependency: string, consumer: string): string => {
    const key = dependency + '\0' + consumer;
    if (reasons.has(key)) return reasons.get(key)!;
    const variants = [sources.get(consumer), previous.get(consumer)].filter((x): x is string => x !== undefined);
    // The current graph records the exact source span and raw Git endpoint
    // evidence for each narrowly suppressed reference. A competing retained
    // path is not excused by this proof.
    const exclusions = !current.reverse.get(dependency)?.has(consumer) && !current.data.get(dependency)?.has(consumer)
      ? current.excluded?.get(key) : undefined;
    if (exclusions?.length && baselineReferences) {
      // Compare source-bound references from the actual baseline scanner,
      // not only its graph. For old analyzers without this evidence, keep the
      // existing conservative classifier below. Every potentially matching
      // baseline source reference must be covered by an exact new proof.
      const proof: EdgeEvidence[] = [];
      let missingBaseline = false;
      for (const source of variants) {
        const sourceId = sourceKey(consumer, source);
        const old = baselineReferences.get(sourceId);
        if (!old) { missingBaseline = true; break; }
        for (const reference of old) {
          const value = reference.path.split('*')[0]!.replace(/\/$/, '');
          const directory = dependency.startsWith(value + '/');
          if (directory && (reference.operation === 'constructed' || (reference.operation !== 'execute' && !rootSet.has(dependency)))) continue;
          if (!resolvedMatch(dependency, consumer, reference.rooted ? '/__repo_harness_ci__/' + reference.path : reference.path)) continue;
          const item = exclusions.find(item => item.source === sourceId && item.start === reference.start && item.end === reference.end
            && (item.reason === 'resolved-static-import' ? reference.operation === 'literal' : reference.operation === 'data'));
          if (!item) { missingBaseline = true; break; }
          proof.push({ source: item.source, line: source.slice(0, item.start).split('\n').length,
            text: source.slice(item.start, item.end), reason: item.reason, ...(item.record ? { record: item.record } : {}) });
        }
        if (missingBaseline) break;
      }
      if (!missingBaseline && proof.length) {
        const reason = [...new Set(proof.map(item => item.reason))].sort().join('+');
        reasons.set(key, reason);
        citations.set(key, proof);
        return reason;
      }
    }
    let reason = 'unclassified';
    const candidates: string[] = [];
    const evidenceRefs: EdgeEvidence[] = [];
    for (const source of variants) {
      const cite = (start: number, end: number, reason: string) => evidenceRefs.push({
        source: sourceKey(consumer, source), line: source.slice(0, start).split('\n').length,
        text: source.slice(start, end), reason,
      });
      const refs = references.get(sourceKey(consumer, source)) ?? [];
      for (const ref of refs.filter(ref => ref.operation === 'constructed' && dependency.startsWith(ref.path.replace(/\/$/, '') + '/'))) {
        candidates.push('directory-construction-only');
        cite(ref.start, ref.end, 'directory-construction-only');
      }
      for (const match of source.matchAll(/['"`]([^'"`\r\n]+)['"`]/g)) {
        const raw = match[1]!;
        if (!matches(dependency, consumer, raw)) continue;
        const evidence = (sourceEvidence.get(sourceKey(consumer, source)) ?? [])
          .filter(item => item.start <= match.index && item.end >= match.index + match[0].length);
        const inert = evidence.find(item => !item.paths);
        const resolved = evidence.find(item => item.paths?.length && item.paths.every(path => !resolvedMatch(dependency, consumer, path)));
        const construction = evidence.find(item => item.reason === 'resolved-construction' && item.paths?.every(path => {
          const value = path.replace('/__repo_harness_ci__/', '').replace(/\/$/, '');
          return dependency.startsWith(value + '/');
        }));
        // Bind this policy to the literal that made the old edge. Another
        // directory read in the same source cannot excuse a removed file edge.
        const directory = !rootSet.has(dependency) && current.data.get(dependency)?.has(consumer)
          ? refs.find(ref => ref.operation !== 'execute' && ref.operation !== 'constructed'
            && ref.start <= match.index && ref.end >= match.index + match[0].length
            && ref.path.replace(/\/$/, '') === raw.replace(/^\.\//, '').replace(/\/$/, '')
            && dependency.startsWith(ref.path.replace(/\/$/, '') + '/')) : undefined;
        const active = refs.some(ref => ref.operation !== 'constructed'
          && resolvedMatch(dependency, consumer, ref.rooted ? '/__repo_harness_ci__/' + ref.path : ref.path));
        const classification = inert?.reason ?? (resolved ? 'path-fragment-resolves-elsewhere' : undefined)
          ?? (construction ? 'directory-construction-only' : undefined)
          ?? (directory ? 'directory-data-not-transitive' : undefined)
          ?? (!/[\/\\]/.test(raw) && !/^[\w.-]+\.[\w]+$/.test(raw) ? 'bare-fragment-not-path' : undefined)
          ?? (consumer.startsWith('src/') && !active && !/import\.meta\.(?:dir|url)|__dirname/.test(source) ? 'product-path-without-module-anchor' : 'unclassified');
        candidates.push(classification);
        const span = inert ?? resolved ?? construction ?? directory;
        cite(span?.start ?? match.index, span?.end ?? match.index + match[0].length, classification);
      }
    }
    // One unexplained old edge source is enough to retain the review blocker.
    if (candidates.length && candidates.every(value => value !== 'unclassified')) reason = [...new Set(candidates)].sort().join('+');
    reasons.set(key, reason);
    citations.set(key, evidenceRefs);
    return reason;
  };
  // Enumerate the complete cut from current reachability to excluded consumers.
  // Every old root-to-dropped-test path must cross this boundary. Checking all cut
  // edges prevents a harmless shortest path from hiding another real consumer.
  const reachable = new Set(roots), currentQueue = [...roots];
  for (const root of roots) for (const consumer of current.data.get(root) ?? []) {
    if (!reachable.has(consumer)) { reachable.add(consumer); currentQueue.push(consumer); }
  }
  for (let i = 0; i < currentQueue.length; i++) for (const consumer of current.reverse.get(currentQueue[i]!) ?? []) {
    if (!reachable.has(consumer)) { reachable.add(consumer); currentQueue.push(consumer); }
  }
  const forward = new Map<string, Set<string>>();
  for (const [dependency, consumers] of baseline) for (const consumer of consumers) {
    const entries = forward.get(consumer) ?? new Set<string>(); entries.add(dependency); forward.set(consumer, entries);
  }
  const ancestors = new Set(dropped), backward = [...dropped];
  for (let i = 0; i < backward.length; i++) for (const dependency of forward.get(backward[i]!) ?? []) {
    if (!ancestors.has(dependency)) { ancestors.add(dependency); backward.push(dependency); }
  }
  const edges: RemovedEdge[] = [];
  for (const [dependency, consumers] of baseline) {
    if (!reachable.has(dependency)) continue;
    for (const consumer of consumers) {
      if (!ancestors.has(consumer) || reachable.has(consumer)) continue;
      const reason = explain(dependency, consumer);
      edges.push({ dependency, consumer, reason, ...(reason !== 'unclassified' ? { evidence: citations.get(dependency + '\0' + consumer) } : {}) });
    }
  }
  const witnesses = dropped.map(test => {
    const path = [test];
    let node = test;
    while (parents.get(node)) { node = parents.get(node)!; path.unshift(node); }
    if (!parents.has(test) || reachable.has(test)) return { test, path, removedEdge: -1, reason: 'unclassified' };
    for (let i = 0; i + 1 < path.length; i++) {
      const dependency = path[i]!, consumer = path[i + 1]!;
      if (!reachable.has(dependency) || reachable.has(consumer)) continue;
      return { test, path, removedEdge: i, reason: explain(dependency, consumer) };
    }
    return { test, path, removedEdge: -1, reason: 'unclassified' };
  });
  return { witnesses, edges };
}
