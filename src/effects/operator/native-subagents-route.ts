import { decodeNativeSubagents, NATIVE_SUBAGENTS_GLOBAL_PATH, NATIVE_SUBAGENTS_PROJECT_ROUTE, unknownNativeSubagents } from '../../core/setup/native-subagents';
import { readRepoHarnessRegistryStrictSnapshot, registeredRootReadable } from '../repo-registry';
import { readNativeSubagentDeclarations } from '../setup/native-tools';
import { errorBody, rejectQuery, sendJson, sendRefusal, type OperatorRead } from './http-helpers';

/** Only local global config or a selected registered project, never an arbitrary path. */
export function createNativeSubagentsRead(env:NodeJS.ProcessEnv=process.env) {
  return (read:OperatorRead):boolean=>{
    const match=NATIVE_SUBAGENTS_PROJECT_ROUTE.exec(read.url.pathname);
    if(!match&&read.url.pathname!==NATIVE_SUBAGENTS_GLOBAL_PATH)return false;
    if(rejectQuery(read,'Native subagent inventory accepts no query parameters.'))return true;
    let repository_id:string|null=null;
    let scope:'global'|'project'='global';
    let declarations;
    if(match){
      repository_id=match[1]!;scope='project';
      let repository;
      try{repository=readRepoHarnessRegistryStrictSnapshot({env}).repos.find(row=>row.id===repository_id);}
      catch{sendRefusal(read.request,read.response,503,errorBody('registry_unavailable','The repository registry could not be read.'),read.headOnly);return true;}
      if(!repository){sendRefusal(read.request,read.response,404,errorBody('repository_not_found','The repository is not registered.'),read.headOnly);return true;}
      declarations=registeredRootReadable(repository)?readNativeSubagentDeclarations(env,repository.path):unknownNativeSubagents();
    }else declarations=readNativeSubagentDeclarations(env);
    sendJson(read.response,200,decodeNativeSubagents({protocol:1,kind:'native_subagents',scope,repository_id,...declarations}),read.headOnly);
    return true;
  };
}
