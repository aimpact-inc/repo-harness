import { GITHUB_REPOSITORY } from '../../core/board/github-repository';
import { KEYED_SOURCE_MAX_AGE_MS, type KeyedSources } from './board-snapshot/keyed-sources';
import { BoardCollectError, GH_MAX_BUFFER_BYTES, ghJson, type GhCallResult, type LeafGhAsync } from './collect-gh';
import type { BoardParentSelection } from './collect-parent';

interface Entry {
  readonly etag: string;
  readonly body: string;
  readonly bytes: number;
  readonly at: number;
}

// A stopped parent releases its HTTP representations with its other keyed sources.
const stores = new WeakMap<KeyedSources, { entries: Map<string, Entry>; bytes: number }>();
const SCOPE_ARGS = ['api', '--hostname', 'github.com', 'user', '--include', '--jq', '.id'];
const QUERY_FIELDS = new Set(['per_page', 'page', 'ref', 'event', 'status', 'branch']);

/** gh applies one header to every --paginate request. Only individual, fully resolved GETs have one validator. */
function endpointOf(args: readonly string[]): string | null {
  if (args.length !== 4 || args[0] !== 'api' || args[1] !== '--hostname' || args[2] !== 'github.com') return null;
  const endpoint = args[3]!;
  const [path, query, extra] = endpoint.split('?');
  const [root, owner, name] = path!.split('/');
  if (extra !== undefined || root !== 'repos' || !owner || !name || !GITHUB_REPOSITORY.test(owner + '/' + name)) return null;
  for (const field of new URLSearchParams(query).keys()) if (!QUERY_FIELDS.has(field)) return null;
  return endpoint;
}

function response(result: GhCallResult) {
  const separator = /\r?\n\r?\n/u.exec(result.stdout);
  if (!separator) return null;
  const headers = result.stdout.slice(0, separator.index);
  const status = /^HTTP\/\d+(?:\.\d+)? (\d{3})\b/u.exec(headers)?.[1];
  if (!status) return null;
  const tags = [...headers.matchAll(/^etag:[ \t]*([^\r\n]*)/gimu)];
  return {
    status: Number(status),
    body: result.stdout.slice(separator.index + separator[0].length),
    etag: tags.length > 1 ? '' : tags[0]?.[1]?.trim(),
    scopes: /^x-oauth-scopes:[ \t]*([^\r\n]*)/imu.exec(headers)?.[1]?.trim(),
    noStore: /^cache-control:[^\r\n]*\bno-store\b/imu.test(headers),
  };
}

/** A long-lived gh process environment can switch accounts. Ask GitHub once per board read for non-secret identity. */
async function authorization(gh: LeafGhAsync) {
  const result = await gh(SCOPE_ARGS);
  const http = response(result);
  if (result.status !== 0) ghJson(SCOPE_ARGS, result);
  if (http?.status !== 200) throw new BoardCollectError('GitHub did not identify the active account', http?.status);
  const id = ghJson(SCOPE_ARGS, { ...result, stdout: http.body });
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw new BoardCollectError('GitHub returned an invalid account id');
  // Fine-grained grants without an observable scope cannot share a representation across reads.
  if (!http.scopes) return null;
  return { id, scopes: http.scopes };
}

/** If-None-Match uses weak comparison. Only the W/ prefix is insignificant. */
function opaqueTag(etag: string): string | undefined {
  return /^(?:W\/)?("[\x21\x23-\x7e]*")$/u.exec(etag)?.[1];
}

function cacheableBody(body: string): boolean {
  try {
    const value: unknown = JSON.parse(body);
    return value !== null && typeof value === 'object';
  } catch { return false; }
}

/** Each request still reaches GitHub, including the second PR head read after its file pages. */
export function conditionalBoardReads(
  input: BoardParentSelection & { readonly repo_root: string },
  sources: KeyedSources,
  gh: LeafGhAsync,
): LeafGhAsync {
  const store = stores.get(sources) ?? { entries: new Map<string, Entry>(), bytes: 0 };
  stores.set(sources, store);
  const { entries } = store;
  const now = Date.now();
  const remove = (key: string, entry: Entry) => {
    entries.delete(key);
    store.bytes -= entry.bytes;
  };
  for (const [key, entry] of entries) {
    if (now - entry.at >= KEYED_SOURCE_MAX_AGE_MS) remove(key, entry);
  }
  let identity: ReturnType<typeof authorization> | undefined;
  return async args => {
    const endpoint = endpointOf(args);
    if (endpoint === null) return gh(args);
    const auth = await (identity ??= authorization(gh));
    if (auth === null) return gh(args);
    const key = JSON.stringify([input.repo_root, input.repository, input.parent_repository, input.parent, auth, endpoint]);
    const prior = entries.get(key);
    const result = await gh([...args, '--include', ...(prior ? ['-H', 'If-None-Match: ' + prior.etag] : [])]);
    const http = response(result);
    const current = entries.get(key);
    if (current) remove(key, current);
    if (!http) {
      if (result.status !== 0) return result;
      throw new BoardCollectError('gh api --include returned no HTTP status');
    }
    if (http.status === 304) {
      // gh exits 1 on HTTP 304. A signal, timeout or unrelated CLI failure is never a cache hit.
      if (!prior || prior !== current || result.error || result.signal || http.body !== ''
        || (result.status !== 0 && !(result.status === 1 && result.stderr?.trim() === 'gh: HTTP 304'))
        || (http.scopes !== undefined && http.scopes !== auth.scopes)
        || (http.etag !== undefined && opaqueTag(http.etag) !== opaqueTag(prior.etag))) {
        throw new BoardCollectError('GitHub returned an unmatched HTTP 304', 304);
      }
      if (!http.noStore) {
        entries.set(key, prior);
        store.bytes += prior.bytes;
      }
      return { status: 0, stdout: prior.body };
    }
    if (result.status === 0 && http.status !== 200) throw new BoardCollectError('Unexpected GitHub HTTP status', http.status);
    if (result.status === 0 && !http.noStore && (http.scopes === undefined || http.scopes === auth.scopes)
      && http.etag && opaqueTag(http.etag) !== undefined
      && cacheableBody(http.body)) {
      const size = Buffer.byteLength(http.body);
      entries.set(key, { etag: http.etag, body: http.body, bytes: size, at: now });
      store.bytes += size;
      for (const [oldest, entry] of entries) {
        if (store.bytes <= GH_MAX_BUFFER_BYTES) break;
        remove(oldest, entry);
      }
    }
    return { ...result, stdout: http.body };
  };
}
