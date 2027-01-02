import { cleanup, effect, signal, Text, View } from "nsh";
import { getJson } from "../../api/client";
import {
  decodeRepositoryOnboardingFacts, repositoryOnboardingFactsPath,
  type RepositoryOnboardingFactsV1, type RepositoryOnboardingToolAction,
} from "@rh/core/operator/repository-onboarding";
import { t } from "../../i18n";
import { Button, Card } from "../../ui";
import { ExternalLink } from "../../components/ExternalLink";

function connectionFacts(props:{readonly repositoryId:string;readonly origin:string|null;readonly active?:boolean;readonly refreshTick?:number}) {
  const observed=signal<RepositoryOnboardingFactsV1|null>(null), busy=signal(false), tick=signal(0);
  effect(()=>{
    const origin=props.origin,id=props.repositoryId,active=props.active!==false;tick();props.refreshTick;
    observed.set(null);busy.set(false);
    if(!origin||!active)return;
    const stop=new AbortController();busy.set(true);
    void getJson(origin,repositoryOnboardingFactsPath(id),decodeRepositoryOnboardingFacts,stop.signal).then(answer=>{
      if(stop.signal.aborted)return;
      if(answer.ok&&answer.data.repository_id===id)observed.set(answer.data);
      busy.set(false);
    });
    return ()=>stop.abort();
  });
  return {observed,busy,refresh:()=>tick.update(n=>n+1)};
}

const REMOTE_KEYS={
  configured:"tools.developer.github.configured",local_only:"tools.developer.github.local",unknown:"tools.developer.github.unknown",
} as const;
const INSTALL_KEYS={
  present:"tools.developer.present",missing:"tools.developer.missing",unknown:"tools.developer.unknown",
} as const;
const AUTH_KEYS={
  authenticated:"tools.developer.authenticated",unauthenticated:"tools.developer.unauthenticated",unknown:"tools.developer.unknown",
} as const;
const ACTION_KEYS={
  install_gh:"tools.developer.installGh",login_gh:"tools.developer.loginGh",
  install_cf:"tools.developer.installCf",login_cf:"tools.developer.loginCf",
} as const;

/** A read only. GitHub or CLI readiness is not a condition for choosing a PM. */
export function RepositoryConnectionStatus(props:{readonly repositoryId:string;readonly origin:string|null}) {
  const facts=connectionFacts(props);
  return <Text testID="pm-onboard-repository-connection" class="text-xs text-muted-foreground">
    {t(facts.busy()?"tools.developer.checking":REMOTE_KEYS[facts.observed()?.github??"unknown"])}
  </Text>;
}

/** The existing Connectors tab starts bounded actions in the app's authenticated Herdr shell. */
export function DeveloperConnections(props:{
  readonly repositoryId:string;readonly origin:string|null;readonly active:boolean;readonly refreshTick?:number;
  readonly launch?: (action:RepositoryOnboardingToolAction)=>Promise<boolean>;
}) {
  const facts=connectionFacts(props);
  const starting=signal<RepositoryOnboardingToolAction|null>(null), problem=signal(false);
  let live=true;cleanup(()=>{live=false;});
  const launch=async(action:RepositoryOnboardingToolAction)=>{
    if(starting()!==null||!props.launch||!facts.observed()?.actions.includes(action))return;
    starting.set(action);problem.set(false);
    try{if(!await props.launch(action)&&live)problem.set(true);}
    catch{if(live)problem.set(true);}
    finally{if(live)starting.set(null);}
  };
  return <Card size="sm" testID="developer-connections" class="gap-2">
    <Text class="text-base font-semibold text-strong">{t("tools.developer.title")}</Text>
    <Text class="text-sm text-muted-foreground">{t("tools.developer.note")}</Text>
    <Text class="text-sm text-foreground" testID="developer-github-remote">{t(facts.busy()?"tools.developer.checking":REMOTE_KEYS[facts.observed()?.github??"unknown"])}</Text>
    <Each of={["gh","cf"] as const} key={name=>name}>{tool=><View class="gap-1 border-t border-hairline pt-2">
      <Text class="text-sm font-semibold text-strong">{tool()==="gh"?"GitHub CLI (gh)":"Cloudflare CLI (cf)"}</Text>
      <Text testID={`developer-install-${tool()}`} class="text-xs text-muted-foreground">{t(INSTALL_KEYS[facts.observed()?.tools[tool()]??"unknown"])}</Text>
      <Text testID={`developer-auth-${tool()}`} class="text-xs text-muted-foreground">{t(AUTH_KEYS[(tool()==="gh"?facts.observed()?.github_auth:facts.observed()?.cf_auth)??"unknown"])}</Text>
      <Each of={(facts.observed()?.actions??[]).filter(action=>action.endsWith(`_${tool()}`))} key={action=>action}>{action=>
        <If when={props.launch!==undefined}>
          <Button testID={`developer-action-${action()}`} size="sm" variant="outline" disabled={starting()!==null}
            loading={starting()===action()} onPress={()=>void launch(action())}>{t(ACTION_KEYS[action()])}</Button>
        </If>
      }</Each>
      <ExternalLink href={tool()==="gh"?"https://cli.github.com/":"https://developers.cloudflare.com/cf/get-started/"} label={t("tools.developer.official")} />
    </View>}</Each>
    <If when={problem()}><Text role="alert" class="text-xs text-warning-text">{t("tools.developer.openFailed")}</Text></If>
    <Button testID="developer-refresh" size="sm" variant="outline" loading={facts.busy()} disabled={starting()!==null} onPress={facts.refresh}>{t("tools.developer.recheck")}</Button>
  </Card>;
}
