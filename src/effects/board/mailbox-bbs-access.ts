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

/** The Supervisor verifies checkout identity against the strict registry on each scope read.
 * Observations name the registration at capture. Each view projects only its supplied scope. */
export interface MailboxBbsPort {
  readScope(): MailboxBbsScope;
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

function stillActive(grant: HomeGrant, current: ActiveScope): boolean {
  if (grant.authorizationRevision !== current.authorizationRevision || grant.expires_at <= Date.now()) return false;
  for (const [id, registration] of grant.repositories) {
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

  scope(): ActiveScope {
    const current = activeScope(this.port.readScope());
    // Retire every affected grant on observed removal, even when a different caller saw it.
    for (const [digest, grant] of this.grants) {
      if (!stillActive(grant, current)) this.grants.delete(digest);
    }
    return current;
  }

  issue(digest: string): number | null {
    const scope = this.scope();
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
    if (!this.has(digest)) return null;
    this.scope();
    const grant = this.grants.get(digest);
    return grant ? [...grant.repositories.keys()] : null;
  }

  revoke(digest: string): void {
    this.grants.delete(digest);
  }

  close(): void {
    this.grants.clear();
  }
}
