import { isRecord } from '../evidence/is-record';

export const SESSION_LOG_HOSTS = ['claude', 'codex', 'pi', 'agy'] as const;
export type SessionLogHost = (typeof SESSION_LOG_HOSTS)[number];

export type SessionLogRole = 'user' | 'assistant' | 'tool' | 'system';

/** One host entry that the format does not map. `hostKind` is the raw host type. */
export interface SessionLogUnknown {
  readonly kind: 'unknown';
  readonly host: SessionLogHost;
  readonly hostKind: string;
  readonly value: unknown;
}

export type SessionLogPart =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'thinking'; readonly text: string }
  | { readonly kind: 'tool_call'; readonly callId: string | null; readonly name: string; readonly input: unknown }
  | { readonly kind: 'image'; readonly mediaType: string | null; readonly data: string | null; readonly url: string | null }
  | {
    readonly kind: 'code_change';
    readonly callId: string | null;
    readonly tool: string;
    readonly path: string | null;
    readonly before: string | null;
    readonly after: string | null;
    readonly patch: string | null;
    readonly input: unknown;
  }
  | SessionLogUnknown;

export interface SessionLogMessage {
  readonly kind: 'message';
  readonly host: SessionLogHost;
  readonly role: SessionLogRole;
  readonly turn: string;
  readonly parts: readonly SessionLogPart[];
  /** Codex marks progress text as `commentary` and the answer of the turn as `final_answer`. Other hosts set none. */
  readonly phase?: 'commentary' | 'final_answer';
}

export type SessionLogEntry = SessionLogMessage | SessionLogUnknown;

export interface SessionLogTurn {
  readonly id: string;
  readonly models: readonly string[];
}

/** Messages and turns of one host session log; entries keep host order. */
export interface SessionLog {
  readonly host: SessionLogHost;
  readonly entries: readonly SessionLogEntry[];
  readonly turns: readonly SessionLogTurn[];
}

/** Claude Code names its synthetic error messages this way; it names no model. */
const SYNTHETIC_MODEL = '<synthetic>';

/** A model name the log can carry in a receipt: non-empty, bounded, no NUL. */
function loggedModel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const model = value.trim();
  return model === '' || model === SYNTHETIC_MODEL || model.includes('\0') || model.length > 512 ? null : model;
}

function textOf(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function hostKindOf(value: unknown, fallback = 'unknown'): string {
  if (isRecord(value) && typeof value.type === 'string' && value.type !== '') return value.type;
  return fallback;
}

function unknown(host: SessionLogHost, hostKind: string, value: unknown): SessionLogUnknown {
  return { kind: 'unknown', host, hostKind, value };
}

interface TurnDraft {
  readonly id: string;
  readonly models: Set<string>;
}

function turnLog() {
  const turns: TurnDraft[] = [];
  let next = 0;
  return {
    create(): TurnDraft {
      const turn = { id: `turn:${next++}`, models: new Set<string>() };
      turns.push(turn);
      return turn;
    },
    finish(): SessionLogTurn[] {
      return turns.map(({ id, models }) => ({ id, models: [...models] }));
    },
  };
}

type ParsedLine =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly raw: string };

function* parsedLines(text: string): Generator<ParsedLine> {
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      yield { ok: true, value: JSON.parse(line) };
    } catch {
      yield { ok: false, raw: line };
    }
  }
}

function knownRole(value: unknown): SessionLogRole | null {
  if (value === 'user') return 'user';
  if (value === 'assistant') return 'assistant';
  if (value === 'toolResult' || value === 'tool') return 'tool';
  if (value === 'system') return 'system';
  return null;
}

function rawMessageOf(entry: Record<string, unknown>): unknown {
  return entry.type === 'response_item' && isRecord(entry.payload) && entry.payload.type === 'message'
    ? entry.payload
    : entry.message;
}

function rawStartsUserTurn(message: Record<string, unknown>): boolean {
  if (message.role !== 'user') return false;
  const content = message.content;
  return !(Array.isArray(content) && content.length > 0
    && content.every((part) => isRecord(part) && part.type === 'tool_result'));
}

function toolCall(callId: string | null, name: string, input: unknown): SessionLogPart {
  return { kind: 'tool_call', callId, name, input };
}

function codeChange(
  callId: string | null,
  tool: string,
  path: string | null,
  before: string | null,
  after: string | null,
  patch: string | null,
  input: unknown,
): SessionLogPart {
  return { kind: 'code_change', callId, tool, path, before, after, patch, input };
}

function piToolPart(block: Record<string, unknown>): SessionLogPart {
  const name = textOf(block.name) ?? '';
  const callId = textOf(block.id);
  const input = block.arguments;
  if (name === 'edit' && isRecord(input)) {
    const edits = Array.isArray(input.edits) ? input.edits : [];
    const single = edits.length === 1 && isRecord(edits[0]) ? edits[0] : null;
    return codeChange(callId, name, textOf(input.path), textOf(single?.oldText), textOf(single?.newText), null, input);
  }
  if (name === 'write' && isRecord(input)) {
    return codeChange(callId, name, textOf(input.path), null, textOf(input.content), null, input);
  }
  return toolCall(callId, name, input);
}

function piPart(host: SessionLogHost, block: unknown): SessionLogPart {
  if (!isRecord(block)) return unknown(host, 'content', block);
  const type = textOf(block.type) ?? 'unknown';
  if (type === 'text') {
    const text = textOf(block.text);
    return text === null ? unknown(host, type, block) : { kind: 'text', text };
  }
  if (type === 'thinking') {
    const text = textOf(block.thinking);
    return text === null ? unknown(host, type, block) : { kind: 'thinking', text };
  }
  if (type === 'image') {
    const data = textOf(block.data);
    const mediaType = textOf(block.mimeType);
    return data !== null && mediaType !== null
      ? { kind: 'image', mediaType, data, url: null }
      : unknown(host, type, block);
  }
  if (type === 'toolCall') return piToolPart(block);
  return unknown(host, type, block);
}

function piContent(host: SessionLogHost, content: unknown): SessionLogPart[] {
  if (typeof content === 'string') return [{ kind: 'text', text: content }];
  if (content === undefined) return [];
  if (!Array.isArray(content)) return [unknown(host, 'content', content)];
  return content.map(block => piPart(host, block));
}

function claudeImage(host: SessionLogHost, block: Record<string, unknown>): SessionLogPart {
  const source = block.source;
  if (isRecord(source)) {
    if (source.type === 'base64') {
      const mediaType = textOf(source.media_type);
      const data = textOf(source.data);
      if (mediaType !== null && data !== null) return { kind: 'image', mediaType, data, url: null };
    }
    if (source.type === 'url') {
      const url = textOf(source.url);
      if (url !== null) return { kind: 'image', mediaType: null, data: null, url };
    }
  }
  return unknown(host, hostKindOf(block, 'image'), block);
}

function claudeToolPart(block: Record<string, unknown>): SessionLogPart {
  const name = textOf(block.name) ?? '';
  const callId = textOf(block.id);
  const input = block.input;
  if (isRecord(input)) {
    const path = textOf(input.file_path);
    if (name === 'Edit') {
      return codeChange(callId, name, path, textOf(input.old_string), textOf(input.new_string), null, input);
    }
    if (name === 'Write') {
      return codeChange(callId, name, path, null, textOf(input.content), null, input);
    }
    if (name === 'MultiEdit') {
      return codeChange(callId, name, path, null, null, null, input);
    }
    if (name === 'NotebookEdit') {
      return codeChange(callId, name, textOf(input.notebook_path) ?? path, null, null, null, input);
    }
  }
  return toolCall(callId, name, input);
}

function claudePart(host: SessionLogHost, block: unknown): SessionLogPart {
  if (!isRecord(block)) return unknown(host, 'content', block);
  const type = textOf(block.type) ?? 'unknown';
  if (type === 'text') {
    const text = textOf(block.text);
    return text === null ? unknown(host, type, block) : { kind: 'text', text };
  }
  if (type === 'thinking') {
    const text = textOf(block.thinking);
    return text === null ? unknown(host, type, block) : { kind: 'thinking', text };
  }
  if (type === 'tool_use') return claudeToolPart(block);
  if (type === 'image') return claudeImage(host, block);
  return unknown(host, type, block);
}

function claudeToolResultParts(host: SessionLogHost, content: unknown): SessionLogPart[] {
  if (typeof content === 'string') return [{ kind: 'text', text: content }];
  if (content === undefined) return [unknown(host, 'tool_result', content)];
  if (!Array.isArray(content)) return [unknown(host, 'tool_result', content)];
  return content.map(block => claudePart(host, block));
}

function claudeContent(host: SessionLogHost, content: unknown): SessionLogPart[] {
  if (typeof content === 'string') return [{ kind: 'text', text: content }];
  if (content === undefined) return [];
  if (!Array.isArray(content)) return [unknown(host, 'content', content)];
  return content.map(block => claudePart(host, block));
}

function claudeBodies(host: SessionLogHost, role: SessionLogRole, content: unknown): { readonly role: SessionLogRole; readonly parts: readonly SessionLogPart[] }[] {
  const blocks = Array.isArray(content) ? content : null;
  const toolResults = role === 'user' && blocks !== null
    ? blocks.filter(block => isRecord(block) && block.type === 'tool_result')
    : [];
  if (toolResults.length === 0) return [{ role, parts: claudeContent(host, content) }];
  const bodies: { readonly role: SessionLogRole; readonly parts: readonly SessionLogPart[] }[] = [];
  const rest = blocks!.filter(block => !(isRecord(block) && block.type === 'tool_result'));
  if (rest.length > 0) bodies.push({ role: 'user', parts: rest.map(block => claudePart(host, block)) });
  const toolParts = toolResults.flatMap(block => claudeToolResultParts(host, (block as Record<string, unknown>).content));
  bodies.push({ role: 'tool', parts: toolParts });
  return bodies;
}

function codexToolPart(name: string, input: unknown, callId: string | null): SessionLogPart {
  if (name === 'apply_patch') {
    return codeChange(callId, name, null, null, null, textOf(input), input);
  }
  return toolCall(callId, name, input);
}

function codexContent(host: SessionLogHost, content: unknown): SessionLogPart[] {
  if (typeof content === 'string') return [{ kind: 'text', text: content }];
  if (content === undefined) return [];
  if (!Array.isArray(content)) return [unknown(host, 'content', content)];
  return content.map(block => {
    if (!isRecord(block)) return unknown(host, 'content', block);
    const type = textOf(block.type) ?? 'unknown';
    if ((type === 'input_text' || type === 'output_text' || type === 'text') && typeof block.text === 'string') {
      return { kind: 'text', text: block.text };
    }
    if (type === 'input_image' || type === 'output_image') {
      const imageUrl = typeof block.image_url === 'string'
        ? block.image_url
        : isRecord(block.image_url) ? textOf(block.image_url.url) : null;
      if (imageUrl !== null) return { kind: 'image', mediaType: null, data: null, url: imageUrl };
    }
    return unknown(host, type, block);
  });
}

function codexReasoning(host: SessionLogHost, payload: Record<string, unknown>): SessionLogPart[] {
  const parts: SessionLogPart[] = [];
  const read = (blocks: unknown, kinds: readonly string[]): void => {
    if (!Array.isArray(blocks)) return;
    for (const block of blocks) {
      if (isRecord(block) && typeof block.text === 'string' && typeof block.type === 'string' && kinds.includes(block.type)) {
        parts.push({ kind: 'thinking', text: block.text });
      } else {
        parts.push(unknown(host, hostKindOf(block, 'reasoning'), block));
      }
    }
  };
  read(payload.summary, ['summary_text']);
  read(payload.content, ['reasoning_text', 'text']);
  if (parts.length === 0) parts.push(unknown(host, 'reasoning', payload));
  return parts;
}

function parsePiOrClaude(host: 'pi' | 'claude', text: string): SessionLog {
  const entries: SessionLogEntry[] = [];
  const turns = turnLog();
  let currentTurn = turns.create();
  for (const line of parsedLines(text)) {
    if (!line.ok) { entries.push(unknown(host, 'invalid_json', line.raw)); continue; }
    const entry = line.value;
    if (!isRecord(entry)) { entries.push(unknown(host, 'invalid_entry', entry)); continue; }
    if (entry.isSidechain === true) { entries.push(unknown(host, hostKindOf(entry), entry)); continue; }
    const message = rawMessageOf(entry);
    if (!isRecord(message)) { entries.push(unknown(host, hostKindOf(entry), entry)); continue; }
    if (rawStartsUserTurn(message)) currentTurn = turns.create();
    else if (message.role === 'assistant') {
      const model = loggedModel(message.model);
      if (model !== null) currentTurn.models.add(model);
    }
    const role = knownRole(message.role);
    if (role === null) { entries.push(unknown(host, hostKindOf(entry), entry)); continue; }
    if (host === 'pi') {
      entries.push({ kind: 'message', host, role, turn: currentTurn.id, parts: piContent(host, message.content) });
    } else {
      for (const body of claudeBodies(host, role, message.content)) {
        entries.push({ kind: 'message', host, role: body.role, turn: currentTurn.id, parts: body.parts });
      }
    }
  }
  return { host, entries, turns: turns.finish() };
}

function parseCodex(text: string): SessionLog {
  const host: SessionLogHost = 'codex';
  const entries: SessionLogEntry[] = [];
  const turns = turnLog();
  const namedTurns = new Map<string, TurnDraft>();
  let codexTurnId: string | null = null;
  let anonymousTurn: TurnDraft | null = null;
  const getTurn = (id: string): TurnDraft => {
    let turn = namedTurns.get(id);
    if (turn === undefined) { turn = turns.create(); namedTurns.set(id, turn); }
    return turn;
  };
  const currentTurn = (): TurnDraft => codexTurnId !== null ? getTurn(codexTurnId) : (anonymousTurn ??= turns.create());
  const addModel = (turnId: unknown, value: unknown): void => {
    const model = loggedModel(value);
    if (model === null) return;
    const id = typeof turnId === 'string' && turnId !== '' ? turnId : codexTurnId;
    (id === null ? currentTurn() : getTurn(id)).models.add(model);
  };
  for (const line of parsedLines(text)) {
    if (!line.ok) { entries.push(unknown(host, 'invalid_json', line.raw)); continue; }
    const entry = line.value;
    if (!isRecord(entry)) { entries.push(unknown(host, 'invalid_entry', entry)); continue; }
    if (entry.isSidechain === true) { entries.push(unknown(host, hostKindOf(entry), entry)); continue; }
    if (entry.type === 'event_msg' && isRecord(entry.payload) && entry.payload.type === 'task_started'
      && typeof entry.payload.turn_id === 'string' && entry.payload.turn_id !== '') {
      codexTurnId = entry.payload.turn_id;
    } else if (entry.type === 'turn_context' && isRecord(entry.payload)) {
      const turnId: string | null = typeof entry.payload.turn_id === 'string' && entry.payload.turn_id !== ''
        ? entry.payload.turn_id : codexTurnId;
      if (turnId !== null) codexTurnId = turnId;
      addModel(turnId, entry.payload.model);
    } else if (entry.type === 'token_usage_record' && isRecord(entry.payload)) {
      addModel(entry.payload.turn_id, entry.payload.model);
    }
    if (entry.type !== 'response_item' || !isRecord(entry.payload)) {
      entries.push(unknown(host, hostKindOf(entry), entry));
      continue;
    }
    const payload = entry.payload;
    const type = textOf(payload.type) ?? '';
    if (type === 'message') {
      const role = knownRole(payload.role);
      if (role === null) { entries.push(unknown(host, hostKindOf(entry), entry)); continue; }
      const phase = payload.phase === 'commentary' || payload.phase === 'final_answer' ? { phase: payload.phase } as const : {};
      entries.push({ kind: 'message', host, role, turn: currentTurn().id, parts: codexContent(host, payload.content), ...phase });
    } else if (type === 'reasoning') {
      entries.push({ kind: 'message', host, role: 'assistant', turn: currentTurn().id, parts: codexReasoning(host, payload) });
    } else if (type === 'function_call' || type === 'custom_tool_call') {
      const name = textOf(payload.name) ?? '';
      const input = type === 'function_call' ? payload.arguments : payload.input;
      const callId = textOf(payload.call_id);
      entries.push({
        kind: 'message', host, role: 'assistant', turn: currentTurn().id,
        parts: [codexToolPart(name, input, callId)],
      });
    } else if (type === 'function_call_output' || type === 'custom_tool_call_output') {
      const output = payload.output;
      const parts = typeof output === 'string' || Array.isArray(output)
        ? codexContent(host, output)
        : [unknown(host, type, output)];
      entries.push({ kind: 'message', host, role: 'tool', turn: currentTurn().id, parts });
    } else {
      entries.push(unknown(host, hostKindOf(entry), entry));
    }
  }
  return { host, entries, turns: turns.finish() };
}

function agyToolPart(call: unknown): SessionLogPart {
  if (!isRecord(call)) return toolCall(null, '', call);
  const name = textOf(call.name) ?? '';
  const args = call.args;
  const callId = textOf(call.id);
  if (name === 'write_file' || name === 'edit_file') {
    const path = isRecord(args) ? textOf(args.Path) : null;
    return codeChange(callId, name, path, null, null, null, args);
  }
  return toolCall(callId, name, args);
}

function agyContent(host: SessionLogHost, content: unknown): SessionLogPart[] {
  if (typeof content === 'string') return [{ kind: 'text', text: content }];
  if (content === undefined || content === null) return [];
  return [unknown(host, 'content', content)];
}

function parseAgy(text: string): SessionLog {
  const host: SessionLogHost = 'agy';
  const entries: SessionLogEntry[] = [];
  const turns = turnLog();
  let currentTurn = turns.create();
  for (const line of parsedLines(text)) {
    if (!line.ok) { entries.push(unknown(host, 'invalid_json', line.raw)); continue; }
    const entry = line.value;
    if (!isRecord(entry)) { entries.push(unknown(host, 'invalid_entry', entry)); continue; }
    const type = textOf(entry.type);
    if (type === 'USER_INPUT') {
      currentTurn = turns.create();
      entries.push({ kind: 'message', host, role: 'user', turn: currentTurn.id, parts: agyContent(host, entry.content) });
    } else if (type === 'ERROR_MESSAGE') {
      currentTurn = turns.create();
      entries.push({ kind: 'message', host, role: 'system', turn: currentTurn.id, parts: agyContent(host, entry.content) });
    } else if (type === 'PLANNER_RESPONSE') {
      const model = loggedModel(entry.model);
      if (model !== null) currentTurn.models.add(model);
      const parts: SessionLogPart[] = [];
      if (typeof entry.thinking === 'string') parts.push({ kind: 'thinking', text: entry.thinking });
      const content = agyContent(host, entry.content);
      parts.push(...content);
      if (Array.isArray(entry.tool_calls)) {
        for (const call of entry.tool_calls) parts.push(agyToolPart(call));
      } else if (entry.tool_calls !== undefined && entry.tool_calls !== null) {
        parts.push(unknown(host, 'tool_calls', entry.tool_calls));
      }
      entries.push({ kind: 'message', host, role: 'assistant', turn: currentTurn.id, parts });
    } else {
      entries.push(unknown(host, hostKindOf(entry), entry));
    }
  }
  return { host, entries, turns: turns.finish() };
}

export const SESSION_LOG_ADAPTERS: Readonly<Record<SessionLogHost, (text: string) => SessionLog>> = {
  claude: text => parsePiOrClaude('claude', text),
  codex: parseCodex,
  pi: text => parsePiOrClaude('pi', text),
  agy: parseAgy,
};

/** Convert one host session log to the shared message format. */
export function parseSessionLog(host: SessionLogHost, text: string): SessionLog {
  return SESSION_LOG_ADAPTERS[host](text);
}
