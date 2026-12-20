import { BbsError, type BbsContextV1, type BbsHomeV1, type BbsMatchV1 } from '../../core/board/bbs';

export interface MailboxBbsRepository {
  readonly repository_id: string;
  /** Identifies one registration, including its generation at this checkout. */
  readonly registration_id: string;
}

export interface MailboxBbsScope {
  readonly authorizationRevision: number;
  readonly registered: readonly MailboxBbsRepository[];
  readonly observed: readonly MailboxBbsRepository[];
}

/** A synchronous registry snapshot brackets the asynchronous check of the effective Git remotes. */
export interface MailboxBbsPort {
  readScope(repositoryIds?: readonly string[]): MailboxBbsScope;
  verifyCheckouts(repositoryIds: readonly string[], signal: AbortSignal): Promise<readonly string[]>;
  home(repositoryIds: readonly string[]): BbsHomeV1;
  context(repositoryId: string, since?: string): BbsContextV1;
  match(repositoryId: string, tags: readonly string[]): BbsMatchV1;
}

interface ActiveScope {
  readonly authorizationRevision: number;
  readonly repositories: ReadonlyMap<string, string>;
}

interface HomeGrant extends ActiveScope {
  readonly expires_at: number;
}

const HOME_GRANT_MS = 5 * 60_000;

function registrations(rows: readonly MailboxBbsRepository[]): Map<string, string> {
  const result = new Map<string, string>();
  for (const { repository_id, registration_id } of rows) {
    if (!repository_id || !registration_id || (result.has(repository_id) && result.get(repository_id) !== registration_id)) {
      throw new Error('bbs_registration_invalid');
    }
    result.set(repository_id, registration_id);
  }
  return result;
}

/** The one rule for a readable repository: its current registration is the registration of its observation. */
export function activeScope({ authorizationRevision, registered, observed }: MailboxBbsScope): ActiveScope {
  if (!Number.isSafeInteger(authorizationRevision) || authorizationRevision < 0) throw new Error('bbs_revision_invalid');
  const repositories = registrations(observed);
  const current = registrations(registered);
  for (const [id, registration] of repositories) {
    if (current.get(id) !== registration) repositories.delete(id);
  }
  return { authorizationRevision, repositories };
}

function stillActive(grant: HomeGrant, current: ActiveScope, checked?: ReadonlySet<string>): boolean {
  if (grant.authorizationRevision !== current.authorizationRevision || grant.expires_at <= Date.now()) return false;
  for (const [id, registration] of grant.repositories) {
    if (checked && !checked.has(id)) continue;
    if (current.repositories.get(id) !== registration) return false;
  }
  return true;
}

/** One instance per mailbox service. A socket retains only its grant digest. */
export class MailboxBbsAccess {
  private readonly grants = new Map<string, HomeGrant>();

  constructor(private readonly source: MailboxBbsPort | null) {}

  get port(): MailboxBbsPort {
    if (!this.source) throw new BbsError('bbs_not_ready');
    return this.source;
  }

  scope(ids?: readonly string[]): ActiveScope {
    let current: ActiveScope;
    try {
      current = activeScope(this.port.readScope(ids));
    } catch (error) {
      this.grants.clear();
      throw error;
    }
    const checked = ids && new Set(ids);
    for (const [digest, grant] of this.grants) {
      if (!stillActive(grant, current, checked)) this.grants.delete(digest);
    }
    return current;
  }

  private async verify(ids: readonly string[], signal: AbortSignal): Promise<ReadonlySet<string>> {
    try {
      const verified = await this.port.verifyCheckouts(ids, signal);
      signal.throwIfAborted();
      return new Set(verified);
    } catch (error) {
      if (!signal.aborted) for (const id of ids) this.revokeRepository(id);
      throw error;
    }
  }

  async verifiedScope(signal: AbortSignal, ids?: readonly string[]): Promise<ActiveScope> {
    signal.throwIfAborted();
    const before = this.scope(ids);
    const candidates = [...before.repositories.keys()];
    if (!candidates.length) return before;
    const verified = await this.verify(candidates, signal);
    const current = this.scope(candidates);
    // A new registration or observation during the probe has no proof from this request.
    const repositories = new Map<string, string>();
    if (current.authorizationRevision === before.authorizationRevision) {
      for (const [id, registration] of before.repositories) {
        if (verified.has(id) && current.repositories.get(id) === registration) repositories.set(id, registration);
      }
    }
    return { authorizationRevision: current.authorizationRevision, repositories };
  }

  async issue(digest: string, signal: AbortSignal): Promise<number | null> {
    const scope = await this.verifiedScope(signal);
    signal.throwIfAborted();
    if (!scope.repositories.size) return null;
    const expires_at = Date.now() + HOME_GRANT_MS;
    this.grants.set(digest, { ...scope, expires_at });
    return expires_at;
  }

  has(digest: string): boolean {
    const grant = this.grants.get(digest);
    if (!grant) return false;
    if (grant.expires_at > Date.now()) return true;
    this.revoke(digest);
    return false;
  }

  homeScope(digest: string): readonly string[] | null {
    const grant = this.grants.get(digest);
    if (!grant) return null;
    const ids = [...grant.repositories.keys()];
    this.scope(ids);
    return this.grants.has(digest) ? ids : null;
  }

  async verifiedHomeScope(digest: string, signal: AbortSignal): Promise<readonly string[] | null> {
    const ids = this.homeScope(digest);
    if (!ids) return null;
    try {
      const verified = await this.verify(ids, signal);
      if (ids.some(id => !verified.has(id))) this.revoke(digest);
      return this.homeScope(digest);
    } catch (error) {
      this.revoke(digest);
      throw error;
    }
  }

  revokeRepository(repositoryId: string): void {
    for (const [digest, grant] of this.grants) {
      if (grant.repositories.has(repositoryId)) this.revoke(digest);
    }
  }

  revoke(digest: string): void {
    this.grants.delete(digest);
  }

  close(): void {
    this.grants.clear();
  }
}
