import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';

import type { ClaudeMcpServer } from './restricted-claude-session';

/** One tool that the operator serves to a restricted chat session. */
export interface HostTool extends Tool {
  readonly handler: (input: Readonly<Record<string, unknown>>, context: { readonly signal: AbortSignal }) =>
    string | CallToolResult | Promise<string | CallToolResult>;
}

export const toolInput = (properties: Record<string, object>, required: string[]): Tool['inputSchema'] =>
  Object.freeze({ type: 'object', properties, required, additionalProperties: false });

/** This endpoint exists only while one chat session owns the tools. */
export async function serveHostTools(
  name: string,
  tools: readonly HostTool[],
  instructions: string,
): Promise<{ readonly server: ClaudeMcpServer; readonly listed: () => boolean; readonly close: () => Promise<void> }> {
  // Load the MCP SDK only when a restricted chat session actually starts (~25 MB RSS saved at server boot).
  const [
    { Server },
    { WebStandardStreamableHTTPServerTransport },
    { CallToolRequestSchema, ListToolsRequestSchema },
  ] = await Promise.all([
    import('@modelcontextprotocol/sdk/server/index.js'),
    import('@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'),
    import('@modelcontextprotocol/sdk/types.js'),
  ]);
  const mcp = new Server({ name, version: '1' }, { capabilities: { tools: {} }, instructions });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true });
  const closing = new AbortController();
  const authorization = `Bearer ${randomBytes(32).toString('base64url')}`;
  const expected = Buffer.from(authorization);
  let listed = false;
  mcp.setRequestHandler(ListToolsRequestSchema, async () => {
    listed = true;
    return { tools: tools.map(({ handler: _handler, ...definition }) => definition) };
  });
  mcp.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    const tool = tools.find(candidate => candidate.name === params.name);
    if (tool === undefined) return { content: [{ type: 'text', text: 'Unknown tool' }], isError: true };
    const answer = await tool.handler(params.arguments ?? {}, { signal: AbortSignal.any([signal, closing.signal]) });
    return typeof answer === 'string' ? { content: [{ type: 'text', text: answer }] } : answer;
  });
  await mcp.connect(transport);
  try {
    const http = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      idleTimeout: 0,
      maxRequestBodySize: 1024 * 1024,
      async fetch(request, listener) {
        if (new URL(request.url).pathname !== '/mcp') return new Response(null, { status: 404 });
        const origin = request.headers.get('origin');
        if (request.headers.get('host') !== listener.url.host || (origin !== null && origin !== listener.url.origin)) {
          return new Response(null, { status: 403 });
        }
        const received = Buffer.from(request.headers.get('authorization') ?? '');
        if (received.length !== expected.length || !timingSafeEqual(received, expected)) return new Response(null, { status: 401 });
        return transport.handleRequest(request);
      },
    });
    return {
      listed: () => listed,
      server: { name, type: 'http', url: new URL('/mcp', http.url).href, headers: { Authorization: authorization } },
      async close() {
        closing.abort();
        try {
          await mcp.close();
        } finally {
          await http.stop(true);
        }
      },
    };
  } catch (error) {
    await mcp.close();
    throw error;
  }
}
