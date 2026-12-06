import { sha256Hex } from '../evidence/sha256';

const ESC = '\x1b';
const OSC_7577_PREFIX = `${ESC}]7577;`;
const ST = `${ESC}\\`;
const UTF8_ENCODER = new TextEncoder();
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Raised when an OSC 7577 Program Resume payload violates protocol invariants. */
export class Osc7577Error extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Osc7577Error';
  }
}

export interface Osc7577RegisterInput {
  readonly pid: number;
  readonly time: number;
  readonly argv: readonly string[];
  readonly token: string;
  readonly cwd?: string;
}

export interface Osc7577ClearInput {
  readonly pid: number;
  readonly time: number;
  readonly token: string;
}

function encodeBase64Bytes(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const hasB1 = i + 1 < bytes.length;
    const hasB2 = i + 2 < bytes.length;
    const b1 = hasB1 ? bytes[i + 1]! : 0;
    const b2 = hasB2 ? bytes[i + 2]! : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(triple >>> 18) & 0x3f]!;
    out += BASE64_ALPHABET[(triple >>> 12) & 0x3f]!;
    out += hasB1 ? BASE64_ALPHABET[(triple >>> 6) & 0x3f]! : '=';
    out += hasB2 ? BASE64_ALPHABET[triple & 0x3f]! : '=';
  }
  return out;
}

/** Encode a UTF-8 string into standard RFC 4648 base64 without Node or Bun I/O globals. */
export function encodeBase64Utf8(value: string): string {
  return encodeBase64Bytes(UTF8_ENCODER.encode(value));
}

function assertPositiveSafeInteger(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Osc7577Error(`osc7577 ${field} must be a positive safe integer`);
  }
}

function assertNonEmptyToken(token: string): void {
  if (typeof token !== 'string' || token.length === 0) {
    throw new Osc7577Error('osc7577 token must be a non-empty string');
  }
}

function assertArgv(argv: readonly string[]): void {
  if (!Array.isArray(argv) || argv.length === 0 || argv.some(arg => typeof arg !== 'string')) {
    throw new Osc7577Error('osc7577 argv must be a non-empty array of strings');
  }
  if (argv[0]!.length === 0) {
    throw new Osc7577Error('osc7577 argv[0] must be non-empty');
  }
}

function assertOptionalCwd(cwd: string | undefined): void {
  if (cwd !== undefined && (typeof cwd !== 'string' || cwd.length === 0)) {
    throw new Osc7577Error('osc7577 cwd must be a non-empty string when provided');
  }
}

/** Compute the plain SHA-256 MAC `sha256(bodyWithoutMac + ':' + token)` used by hc OSC 7577. */
export function computeOsc7577Mac(bodyWithoutMac: string, token: string): string {
  if (typeof bodyWithoutMac !== 'string' || bodyWithoutMac.length === 0) {
    throw new Osc7577Error('osc7577 body must be a non-empty string');
  }
  assertNonEmptyToken(token);
  return sha256Hex(`${bodyWithoutMac}:${token}`);
}

function encodeOsc7577Sequence(bodyWithoutMac: string, token: string): string {
  const mac = computeOsc7577Mac(bodyWithoutMac, token);
  return `${OSC_7577_PREFIX}${bodyWithoutMac}:mac=${mac}${ST}`;
}

/** Encode a signed OSC 7577 Program Resume registration sequence (`ESC ] 7577 ; ... ESC \`). */
export function encodeOsc7577Register(input: Osc7577RegisterInput): string {
  assertPositiveSafeInteger(input.pid, 'pid');
  assertPositiveSafeInteger(input.time, 'time');
  assertArgv(input.argv);
  assertNonEmptyToken(input.token);
  assertOptionalCwd(input.cwd);
  const encodedArgv = input.argv.map(encodeBase64Utf8).join(',');
  const baseBody = `pid=${input.pid}:time=${input.time}:argv=${encodedArgv}`;
  const body = input.cwd === undefined ? baseBody : `${baseBody}:cwd=${encodeBase64Utf8(input.cwd)}`;
  return encodeOsc7577Sequence(body, input.token);
}

/** Encode a signed OSC 7577 Program Resume clear sequence (`clear=1`) for clean shutdown. */
export function encodeOsc7577Clear(input: Osc7577ClearInput): string {
  assertPositiveSafeInteger(input.pid, 'pid');
  assertPositiveSafeInteger(input.time, 'time');
  assertNonEmptyToken(input.token);
  return encodeOsc7577Sequence(`pid=${input.pid}:time=${input.time}:clear=1`, input.token);
}
