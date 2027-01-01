// A synthetic local Codex wire endpoint, never a model or command execution.
import { createInterface } from 'node:readline';
import { appendFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('codex-cli 0.180.0'); process.exit(0); }
if (args.includes('--help')) { console.log('Usage: codex app-server'); process.exit(0); }
if (args[0] !== 'app-server' || !args.includes('stdio://')) process.exit(2);
setTimeout(() => process.exit(6), 15_000).unref();
if (process.env.FIXTURE_PID) writeFileSync(process.env.FIXTURE_PID, String(process.pid));
const threadId = 'fixture-thread', turnId = 'fixture-turn';
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const result = (id, value) => send({ id, result: value });
const notify = (method, params) => send({ method, params });
async function listMcp(entry) {
  const url = new URL(entry.url);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/mcp' || url.username || url.password) throw Error('non-fixture-url');
  const headers = { ...entry.http_headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const post = async body => {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', ...body }), redirect: 'error', signal: AbortSignal.timeout(2000) });
    if (!res.ok) throw Error('MCP ' + res.status);
    const sid = res.headers.get('mcp-session-id'); if (sid) headers['mcp-session-id'] = sid;
    if (res.status === 202 || res.status === 204) return null;
    return res.json();
  };
  const init = await post({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } } });
  if (!init?.result) throw Error('MCP init');
  headers['mcp-protocol-version'] = init.result.protocolVersion;
  await post({ method: 'notifications/initialized' });
  const listed = await post({ id: 2, method: 'tools/list', params: {} });
  if (!listed?.result?.tools?.some(t => t.name === 'fixture_read')) throw Error('MCP list');
}
const complete = () => {
  notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', id: 'reply', text: 'fixture settled', phase: 'final_answer' } });
  notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed', items: [] } });
};
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const m = JSON.parse(line), p = m.params ?? {};
  if (process.env.FIXTURE_TRACE) appendFileSync(process.env.FIXTURE_TRACE, (m.method ?? 'response') + ' ' + Object.keys(p).join(',') + '\n');
  if (m.id === 'fixture-ask' && !m.method) {
    if (m.result?.decision !== 'decline') process.exit(3);
    if (!process.env.FIXTURE_OPEN_ASK) complete();
    continue;
  }
  switch (m.method) {
    case 'initialize': result(m.id, { userAgent: 'codex-cli/0.180.0 (fixture)' }); break;
    case 'initialized': break;
    case 'config/read': result(m.id, { config: {} }); break;
    case 'thread/start': {
      const entries = Object.values(p.config?.mcp_servers ?? {});
      if (entries.length !== 1 || p.developerInstructions !== 'fixture-system') process.exit(4);
      await listMcp(entries[0]);
      if (process.env.FIXTURE_TRACE) appendFileSync(process.env.FIXTURE_TRACE, 'tools listed\n');
      if (process.env.FIXTURE_OPEN_ASK) send({ id: 'fixture-ask', method: 'item/fileChange/requestApproval', params: { threadId, turnId, itemId: 'fixture-file', reason: 'fixture opening; no write' } });
      result(m.id, { thread: { id: threadId }, model: process.env.FIXTURE_MODEL_MISMATCH ? 'other-model' : p.model, sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never' });
      if (process.env.FIXTURE_TRACE) appendFileSync(process.env.FIXTURE_TRACE, 'thread reply sent\n');
      break;
    }
    case 'turn/start': {
      if (p.threadId !== threadId || p.clientUserMessageId !== '3e3aa3f8-4fc6-4c5d-b8cb-4cb2008fe3f5') process.exit(5);
      result(m.id, { turn: { id: turnId } });
      notify('turn/started', { threadId, turn: { id: turnId, status: 'inProgress', items: [] } });
      notify('item/started', { threadId, turnId, item: { id: 'user', type: 'userMessage', clientId: p.clientUserMessageId, content: p.input } });
      if (process.env.FIXTURE_ASK) send({ id: 'fixture-ask', method: 'item/fileChange/requestApproval', params: { threadId, turnId, itemId: 'fixture-file', reason: 'fixture only; no write' } });
      else complete();
      break;
    }
    case 'turn/interrupt': result(m.id, {}); notify('turn/completed', { threadId, turn: { id: turnId, status: 'interrupted', items: [] } }); break;
    default: if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: 'fixture unsupported method' } });
  }
}

if (process.env.FIXTURE_TRACE) appendFileSync(process.env.FIXTURE_TRACE, 'stdin EOF\n');
process.exit(0);
