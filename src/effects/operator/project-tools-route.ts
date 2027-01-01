import { PROJECT_TOOLS_ROUTE, decodeProjectTools, unknownProjectToolDeclarations } from '../../core/setup/project-tools';
import { readRepoHarnessRegistryStrictSnapshot, registeredRootReadable } from '../repo-registry';
import { readProjectToolDeclarations } from '../setup/native-tools';
import { errorBody, rejectQuery, sendJson, sendRefusal, type OperatorRead } from './http-helpers';

/** Read-only selected registered project, no arbitrary path parameter or native command. */
export function createProjectToolsRead(env?: NodeJS.ProcessEnv) {
  return (input: OperatorRead): boolean => {
    const route = PROJECT_TOOLS_ROUTE.exec(input.url.pathname);
    if (!route) return false;
    if (rejectQuery(input, 'The project tool declarations route accepts no query parameters.')) return true;
    const repository_id = route[1]!;
    let repository;
    try { repository = readRepoHarnessRegistryStrictSnapshot({ env }).repos.find(row => row.id === repository_id); }
    catch { sendRefusal(input.request, input.response, 503, errorBody('registry_unavailable', 'The repository registry could not be read.'), input.headOnly); return true; }
    if (!repository) {
      sendRefusal(input.request, input.response, 404, errorBody('repository_not_found', 'The repository is not registered.'), input.headOnly);
      return true;
    }
    const rows = registeredRootReadable(repository) ? readProjectToolDeclarations(repository.path) : unknownProjectToolDeclarations();
    sendJson(input.response, 200, decodeProjectTools({ protocol: 1, kind: 'project_tool_declarations', repository_id, ...rows }), input.headOnly);
    return true;
  };
}
