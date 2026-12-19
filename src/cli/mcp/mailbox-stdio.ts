import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMailboxMcpServer } from './mailbox-server';

export async function startMailboxMcpStdio(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const server = createMailboxMcpServer({ env });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
