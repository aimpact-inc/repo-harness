import { safeMcpServerId } from '../../core/setup/native-tools';
import { McpRemovalRefusal, removeNativeMcp } from '../setup/mcp-removal';
import { registeredRepositoryPath } from './repository-policy';
import type { OperatorWriteRoute } from './write-channel';
import { OperatorWriteRefusal } from './write-run';

export const OPERATOR_MCP_REMOVE_ROUTE = /^\/api\/v1\/tools\/mcp\/remove$/u;
export function mcpRemovalWriteRoute(env: NodeJS.ProcessEnv = process.env, refresh: () => void): OperatorWriteRoute {
  return {
    id: 'mcp_remove', path: OPERATOR_MCP_REMOVE_ROUTE,
    decode(fields) {
      const {provider,id,repository_id} = fields;
      if (Object.keys(fields).sort().join() !== 'id,provider,repository_id' || (provider !== 'claude' && provider !== 'codex') || !safeMcpServerId(id)
        || (repository_id !== null && (typeof repository_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(repository_id)))) throw new Error('Expected provider, MCP id and exact registered repository id or null for global.');
      return {
        operation: 'mcp_remove', target: `mcp:${provider}:${repository_id ?? 'global'}`, input: {provider,id,repository_id},
        execute: async () => {
          const root = repository_id === null ? undefined : registeredRepositoryPath(repository_id, env);
          try { removeNativeMcp(provider,id,env,root); }
          catch (error) {
            if (!(error instanceof McpRemovalRefusal)) throw error;
            throw new OperatorWriteRefusal(409,'mcp_remove_refused',error.message,'Reload the list or edit the supported native declaration manually.');
          }
          refresh();
          return {status:200,body:{provider,id,repository_id,removed:true}};
        },
      };
    },
  };
}
