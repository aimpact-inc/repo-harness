import { decodeRepositoryOnboardingFacts,REPOSITORY_ONBOARDING_FACTS_ROUTE } from '../../core/operator/repository-onboarding';
import { readRepoHarnessRegistryStrictSnapshot,registeredRootReadable } from '../repo-registry';
import { readRepositoryOnboardingFacts } from '../setup/repository-onboarding';
import { errorBody,rejectQuery,sendJson,sendRefusal,type OperatorRead } from './http-helpers';
export function createRepositoryOnboardingRead(env:NodeJS.ProcessEnv=process.env) {
  return async(read:OperatorRead):Promise<boolean>=>{
    const match=REPOSITORY_ONBOARDING_FACTS_ROUTE.exec(read.url.pathname);
    if(!match)return false;
    if(rejectQuery(read,'Repository onboarding facts accept no query selectors.'))return true;
    let repository;
    try{repository=readRepoHarnessRegistryStrictSnapshot({env}).repos.find(repo=>repo.id===match[1]);}
    catch{sendRefusal(read.request,read.response,503,errorBody('registry_unavailable','The repository registry could not be read.'),read.headOnly);return true;}
    if(!repository){sendRefusal(read.request,read.response,404,errorBody('repository_not_found','The repository is not registered.'),read.headOnly);return true;}
    if(!registeredRootReadable(repository)){sendRefusal(read.request,read.response,503,errorBody('repository_unavailable','The repository could not be read.'),read.headOnly);return true;}
    sendJson(read.response,200,decodeRepositoryOnboardingFacts(await readRepositoryOnboardingFacts(repository.path,repository.id,env)),read.headOnly);
    return true;
  };
}
