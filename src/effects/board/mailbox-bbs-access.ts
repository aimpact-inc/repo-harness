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

export interface ConversationRegistration extends MailboxBbsRepository {
  readonly operator_repository_id: string;
  readonly authorizationRevision: number;
  readonly checkout: string;
}

/** A synchronous registry snapshot brackets the asynchronous check of the effective Git remotes. */
export interface MailboxBbsPort {
  readScope(repositoryIds?: readonly string[]): MailboxBbsScope;
  verifyCheckouts(repositoryIds: readonly string[], signal: AbortSignal): Promise<readonly string[]>;
  resolveConversation(operatorId: string, signal: AbortSignal): Promise<ConversationRegistration | null>;
  verifyConversation(registration: ConversationRegistration, signal: AbortSignal): Promise<boolean>;
  home(repositoryIds: readonly string[]): BbsHomeV1;
  context(repositoryId: string, since?: string): BbsContextV1;
  match(repositoryId: string, tags: readonly string[]): BbsMatchV1;
}

interface ActiveScope {
  readonly authorizationRevision: number;
  readonly repositories: ReadonlyMap<string, string>;
}

type DesktopGrant = { readonly expires_at: number } & (
  | ({ readonly kind: 'home' } & ActiveScope)
  | ({ readonly kind: 'factory'; readonly registryRevision: number } & ActiveScope)
  | ({ readonly kind: 'conversation' } & ConversationRegistration)
);

const GRANT_MS = 5 * 60_000;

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

/** A BBS projection needs an observation from the current registration. */
export function activeScope({ authorizationRevision, registered, observed }: MailboxBbsScope): ActiveScope {
  if (!Number.isSafeInteger(authorizationRevision) || authorizationRevision < 0) throw new Error('bbs_revision_invalid');
  const repositories = registrations(observed);
  const current = registrations(registered);
  for (const [id, registration] of repositories) {
    if (current.get(id) !== registration) repositories.delete(id);
  }
  return { authorizationRevision, repositories };
}

function stillActive(grant: DesktopGrant, current: ActiveScope, checked?: ReadonlySet<string>): boolean {
  if (grant.authorizationRevision !== current.authorizationRevision || grant.expires_at <= Date.now()) return false;
  if (grant.kind === 'conversation') return true;
  for (const [id, registration] of grant.repositories) {
    if (checked && !checked.has(id)) continue;
    if (current.repositories.get(id) !== registration) return false;
  }
  return true;
}

/** One instance per mailbox service. A socket retains only its grant digest. */
export class MailboxBbsAccess {
  private readonly grants = new Map<string, DesktopGrant>();
  // The numeric repository id is unknown until the lookup returns. Retain revocations only during that lookup.
  private readonly pending = new Map<string, Set<string>>();

  constructor(private readonly source: MailboxBbsPort | null) {}

  get hasPort(): boolean {
    return this.source !== null;
  }

  get port(): MailboxBbsPort {
    if (!this.source) throw new BbsError('bbs_not_ready');
    return this.source;
  }

  scope(ids?: readonly string[]): ActiveScope {
    let current: ActiveScope;
    try {
      current = activeScope(this.port.readScope(ids));
    } catch (error) {
      this.close();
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

  async issueHome(digest: string, signal: AbortSignal) {
    const scope = await this.verifiedScope(signal);
    signal.throwIfAborted();
    if (!scope.repositories.size) return null;
    const expires_at = Date.now() + GRANT_MS;
    this.grants.set(digest, { ...scope, kind: 'home', expires_at });
    return { expires_at };
  }

  async issueFactory(digest: string, registryRevision: number, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!Number.isSafeInteger(registryRevision) || registryRevision < 0) return null;
    let authorizationRevision = registryRevision;
    let repositories: ReadonlyMap<string, string> = new Map();
    if (this.source !== null) {
      try {
        const scope = await this.verifiedScope(signal);
        signal.throwIfAborted();
        authorizationRevision = scope.authorizationRevision;
        repositories = scope.repositories;
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof BbsError)) throw error;
      }
    }
    const expires_at = Date.now() + GRANT_MS;
    this.grants.set(digest, { kind: 'factory', registryRevision, authorizationRevision, repositories, expires_at });
    return { expires_at };
  }

  factoryGrantScope(digest: string, currentRegistryRevision: number): readonly string[] | null {
    const grant = this.grant(digest);
    if (grant?.kind !== 'factory') return null;
    if (grant.registryRevision !== currentRegistryRevision) {
      this.revoke(digest);
      return null;
    }
    const ids = [...grant.repositories.keys()];
    if (ids.length > 0) {
      this.scope(ids);
      return this.grants.has(digest) ? ids : null;
    }
    return ids;
  }

  async verifiedFactoryGrantScope(digest: string, currentRegistryRevision: number, signal: AbortSignal): Promise<readonly string[] | null> {
    try {
      const ids = this.factoryGrantScope(digest, currentRegistryRevision);
      if (ids === null) return null;
      if (ids.length > 0) {
        const verified = await this.verify(ids, signal);
        if (ids.some(id => !verified.has(id))) this.revoke(digest);
      }
      return this.factoryGrantScope(digest, currentRegistryRevision);
    } catch (error) {
      this.revoke(digest);
      throw error;
    }
  }

  async issueConversation(digest: string, operator_repository_id: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const expires_at = Date.now() + GRANT_MS;
    const revoked = new Set<string>();
    this.pending.set(digest, revoked);
    try {
      const registration = await this.port.resolveConversation(operator_repository_id, signal);
      signal.throwIfAborted();
      if (!registration || registration.operator_repository_id !== operator_repository_id
        || !this.pending.has(digest) || revoked.has(registration.repository_id) || expires_at <= Date.now()) return null;
      this.grants.set(digest, { ...registration, kind: 'conversation', expires_at });
      return { repository_id: registration.repository_id, expires_at };
    } finally {
      this.pending.delete(digest);
    }
  }

  grant(digest: string): DesktopGrant | null {
    const grant = this.grants.get(digest);
    if (!grant) return null;
    if (grant.expires_at > Date.now()) return grant;
    this.revoke(digest);
    return null;
  }

  grantScope(digest: string): readonly string[] | null {
    const grant = this.grant(digest);
    if (grant?.kind !== 'home') return null;
    const ids = [...grant.repositories.keys()];
    this.scope(ids);
    return this.grants.has(digest) ? ids : null;
  }

  async verifiedGrantScope(digest: string, signal: AbortSignal): Promise<readonly string[] | null> {
    try {
      const grant = this.grant(digest);
      if (grant?.kind === 'conversation') {
        const verified = await this.port.verifyConversation(grant, signal);
        signal.throwIfAborted();
        if (!verified) this.revoke(digest);
        return this.grant(digest) === grant ? [grant.repository_id] : null;
      }
      const ids = this.grantScope(digest);
      if (!ids) return null;
      const verified = await this.verify(ids, signal);
      if (ids.some(id => !verified.has(id))) this.revoke(digest);
      return this.grantScope(digest);
    } catch (error) {
      this.revoke(digest);
      throw error;
    }
  }

  revokeConversations(repositoryId: string): void {
    for (const revoked of this.pending.values()) revoked.add(repositoryId);
    for (const [digest, grant] of this.grants) {
      if (grant.kind === 'conversation' && grant.repository_id === repositoryId) this.revoke(digest);
    }
  }

  revokeRepository(repositoryId: string): void {
    this.revokeConversations(repositoryId);
    for (const [digest, grant] of this.grants) {
      if ((grant.kind === 'home' || grant.kind === 'factory') && grant.repositories.has(repositoryId)) this.revoke(digest);
    }
  }

  revoke(digest: string): void {
    this.pending.delete(digest);
    this.grants.delete(digest);
  }

  close(): void {
    this.pending.clear();
    this.grants.clear();
  }
}
