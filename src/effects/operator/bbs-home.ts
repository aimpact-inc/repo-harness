import { decodeBbsHome, type BbsHomeV1 } from '../../core/board/bbs';
import { isRecord } from '../../core/evidence/is-record';
import { mailboxClientRequestAsync } from '../board/mailbox-client';
import { isSeatContext, readSupervisorKey } from '../board/supervisor-start';
import { errorBody, rejectQuery, sendJson, sendRefusal, type OperatorRead } from './http-helpers';
import type { OperatorErrorResponseV1 } from './server';
import { admitOperatorBody } from './write-channel';
import { OperatorWriteRefusal } from './write-run';

export const OPERATOR_HOME_BBS_PATH = '/api/v1/home/bbs' as const;

/** The service issues a grant for five minutes. A longer one is not the grant that this route may hold. */
const GRANT_MAX_LIFETIME_MS = 5 * 60_000;
/** Live factory reads combine local checkout probes and a bounded Herdr snapshot. */
const FACTORY_READ_TIMEOUT_MS = 8_000;
/** A 256-bit key in base64url or hex. */
const GRANT_KEY = /^[A-Za-z0-9_-]{43,128}$/u;

interface HomeGrant {
  readonly key: string;
  readonly expires_at: number;
}

const SUPERVISOR_ACTION = 'Start rh board supervisor outside the seats, then retry.';
const REFUSALS = {
  home_caller_forbidden: [403, 'A seat cannot read the home board.', 'Start the Operator outside the seats.'],
  home_access_denied: [403, 'No registered repository has a board report that the Supervisor can verify.', 'Start rh board supervisor for a registered repository, then reload.'],
  home_access_ended: [403, 'Access to the home board ended.', 'Reload the home board.'],
  supervisor_not_running: [503, 'The mailbox service is not running.', SUPERVISOR_ACTION],
  supervisor_key_unreadable: [503, 'The Supervisor key of this home is not readable.', SUPERVISOR_ACTION],
  supervisor_key_rejected: [503, 'The mailbox service refused the Supervisor key of this home.', 'Restart rh board supervisor, then retry.'],
  home_unavailable: [502, 'The mailbox service did not return a valid home board.', 'Retry. If the error stays, restart rh board supervisor.'],
  busy: [503, 'Too many home board reads are running.', 'Wait for the other reads to finish, then retry.'],
  server_closing: [503, 'The operator server is closing.', 'Reopen the desktop app.'],
} as const satisfies Record<string, readonly [number, string, string]>;

/** Fixed text only: a service error, a key or a path never reaches the reply. */
function refusal(code: keyof typeof REFUSALS): OperatorWriteRefusal {
  const [status, message, nextAction] = REFUSALS[code];
  return new OperatorWriteRefusal(status, code, message, nextAction);
}

const accessRefused = (error: string): boolean => error === 'mail_caller_unbound' || error === 'mail_scope_denied';

/**
 * The home board for the native Desktop channel. The Supervisor key buys one temporary read-only grant, held only in
 * this closure. Every request reads the board again, so the service checks the current scope each time.
 */
export function createOperatorBbsHome(options: {
  readonly env?: NodeJS.ProcessEnv;
  readonly token: string;
  readonly max_concurrency: number;
}) {
  const env = options.env ?? process.env;
  let active = 0;
  let closed = false;

  const revoke = (key: string) => mailboxClientRequestAsync(env, key, { op: 'revoke_bbs_home' });

  const createLease = (grantOp: 'grant_bbs_home' | 'grant_factory_home') => {
    let current: HomeGrant | null = null;
    let pending: Promise<HomeGrant> | null = null;

    const requestGrant = async (): Promise<HomeGrant> => {
      let supervisorKey: string | null;
      try { supervisorKey = readSupervisorKey(env); }
      catch { throw refusal('supervisor_key_unreadable'); }
      if (supervisorKey === null) throw refusal('supervisor_not_running');
      const response = await mailboxClientRequestAsync(env, supervisorKey, { op: grantOp });
      if (!response.ok) {
        throw refusal(response.error === 'mailbox_daemon_unavailable' ? 'supervisor_not_running'
          : response.error === 'mail_caller_unbound' ? 'supervisor_key_rejected'
            : response.error === 'mail_scope_denied' ? 'home_access_denied' : 'home_unavailable');
      }
      const { key, expires_at } = isRecord(response.result) ? response.result : {};
      if (typeof key !== 'string' || !GRANT_KEY.test(key)) throw refusal('home_unavailable');
      const now = Date.now();
      if (typeof expires_at !== 'number' || !Number.isSafeInteger(expires_at) || expires_at <= now || expires_at > now + GRANT_MAX_LIFETIME_MS) {
        await revoke(key);
        throw refusal('home_unavailable');
      }
      return { key, expires_at };
    };

    return {
      /** Concurrent requests share one grant request, and its failure. */
      lease: async (): Promise<HomeGrant> => {
        if (current !== null && Date.now() < current.expires_at) return current;
        current = null;
        pending ??= requestGrant().then(grant => (current = grant)).finally(() => { pending = null; });
        return pending;
      },
      drop: async (grant: HomeGrant): Promise<void> => {
        if (current === grant) {
          current = null;
          await revoke(grant.key);
        }
      },
      close: async (): Promise<void> => {
        await pending?.catch(() => {});
        const grant = current;
        current = null;
        if (grant !== null && Date.now() < grant.expires_at) await revoke(grant.key);
      },
    };
  };

  const homeLease = createLease('grant_bbs_home');
  const factoryLease = createLease('grant_factory_home');

  const read = async (factory: boolean): Promise<BbsHomeV1> => {
    if (closed) throw refusal('server_closing');
    if (isSeatContext(env)) throw refusal('home_caller_forbidden');
    const slot = factory ? factoryLease : homeLease;
    const grant = await slot.lease();
    if (closed) throw refusal('server_closing');
    const response = await mailboxClientRequestAsync(
      env,
      grant.key,
      { op: factory ? 'factory_home' : 'bbs_home' },
      factory ? { timeoutMs: FACTORY_READ_TIMEOUT_MS } : undefined,
    );
    if (closed) throw refusal('server_closing');
    if (!response.ok && accessRefused(response.error)) {
      // This request ends here. Only a new authenticated request can ask the Supervisor again.
      await slot.drop(grant);
      throw refusal('home_access_ended');
    }
    if (Date.now() >= grant.expires_at) throw refusal('home_access_ended');
    if (!response.ok) throw refusal(response.error === 'mailbox_daemon_unavailable' ? 'supervisor_not_running' : 'home_unavailable');
    try { return decodeBbsHome(response.result); }
    catch { throw refusal('home_unavailable'); }
  };

  /** The server has checked Host and Origin and matched the path and POST. All checks here come before key access. */
  const handle = async (input: OperatorRead): Promise<void> => {
    const { request, response } = input;
    // The native channel sends neither header, and a browser always sends one on POST.
    if (request.headers.origin !== undefined || request.headers['sec-fetch-site'] !== undefined) {
      sendRefusal(request, response, 403, errorBody('origin_not_allowed', 'Only the native desktop channel can read the home board.', 'Open the home board in the desktop app.'));
      return;
    }
    if (rejectQuery(input, 'The home board takes no query parameters.', 'Remove query parameters.')) return;
    const admission = await admitOperatorBody({ request, token: options.token });
    if (!admission.ok) {
      const { status, body, close } = admission.reply;
      sendRefusal(request, response, status, body as unknown as OperatorErrorResponseV1, false, close ? { Connection: 'close' } : {});
      return;
    }
    const fields = Object.keys(admission.fields);
    if (fields.length > 0 && (fields.length !== 1 || fields[0] !== 'factory' || admission.fields.factory !== true)) {
      sendRefusal(request, response, 400, errorBody('invalid_body', 'The request body must be an empty JSON object or a live factory read.', 'Send {} or {"factory":true}.'));
      return;
    }
    try {
      if (active >= options.max_concurrency) throw refusal('busy');
      active += 1;
      let home: BbsHomeV1;
      try { home = await read(admission.fields.factory === true); }
      finally { active -= 1; }
      sendJson(response, 200, home);
    } catch (error) {
      if (!(error instanceof OperatorWriteRefusal)) throw error;
      sendRefusal(request, response, error.status, errorBody(error.code, error.message, error.next_action));
    }
  };

  /** A grant that arrives during close is revoked too. */
  const close = async (): Promise<void> => {
    closed = true;
    await Promise.all([homeLease.close(), factoryLease.close()]);
  };

  return { handle, close };
}
