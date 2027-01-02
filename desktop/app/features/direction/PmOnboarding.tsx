import { cleanup, effect, signal, Storage, Text, View, Scroll, type Accessor } from "nsh";
import { OperatorHost } from "repo-harness-native";
import { PM_DEFAULT_BRAIN_PATH, decodePmDefaultBrainDiscovery, decodePmDefaultBrainResult, type PmDefaultBrainDiscovery } from "@rh/core/operator/pm-default-brain";
import type { PmBrainChoice } from "@rh/core/operator/pm-configuration";
import type { OperatorStore } from "../../api/client";
import { registeredLabel } from "../../api/reads";
import { postDecodedWrite } from "../../api/write-result";
import { t } from "../../i18n";
import { createOpenRepository, OpenRepositoryDialog } from "../../shell/OpenRepository";
import { PmOnboardingSeats } from "./PmOnboardingSeats";
import { NewProjectDialog } from "../../shell/NewProjectDialog";
import { toolsLocation } from "../../api/location";
import { RepositoryConnectionStatus } from "../tools/DeveloperConnections";
import { Button, Card } from "../../ui";

const DEFERRED = "repo-harness:pm-onboarding-deferred";
const CHECKPOINT = "repo-harness:pm-onboarding-checkpoint";
type Checkpoint={readonly repo:string;readonly stage:"brain"|"seats"|"intro"};
function decodeCheckpoint(raw:string|null):Checkpoint|null {
  try {
    const value=JSON.parse(raw??"null");
    return value!==null&&typeof value==="object"&&Object.keys(value).sort().join()==="repo,stage"&&
      typeof value.repo==="string"&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value.repo)&&
      ["brain","seats","intro"].includes(value.stage)?value as Checkpoint:null;
  }catch{return null;}
}
export function clearPmOnboardingCheckpoint():void {void Storage.setItem(CHECKPOINT,"").catch(()=>{});}

const sameBrain = (a: {harness:string;model:string}|null,b:{harness:string;model:string}) =>
  a?.harness===b.harness && a.model===b.model;
const definitiveRefusals=new Set(["invalid_request","owner_required","revision_conflict","brain_unavailable","brain_discovery_unavailable","config_invalid","write_unavailable"]);
type Host={ readonly origin:string };
type Pending={readonly id:string; readonly revision:string; readonly brain:PmBrainChoice; readonly repo:string};

/** The first conversation is a project choice, then an observed Runtime choice. No agent runs here. */
export function PmOnboarding(props:{readonly store:OperatorStore;readonly host:Accessor<Host|null>;readonly onReady:(id:string)=>void}) {
  const deferred=signal<boolean|null>(null), discovery=signal<PmDefaultBrainDiscovery|null>(null);
  const repo=signal<string|null>(null), busy=signal(false), failed=signal(false), done=signal(false), seats=signal<string|null>(null);
  const newProject=signal(false), completedProject=signal<string|null>(null);
  let live=true, sequence=0, pending:Pending|null=null;
  let environmentReturn:{readonly host:Host;readonly repo:string}|null=null;
  const saveCheckpoint=async(value:Checkpoint|null)=>{await Storage.setItem(CHECKPOINT,value?JSON.stringify(value):"").catch(()=>{});};

  cleanup(()=>{live=false;sequence++;});
  void Storage.getItem(DEFERRED).catch(()=>null).then(value=>{if(live)deferred.set(value==="yes");});
  const registered=()=> {
    const scope=props.store.registryObservation(),host=props.host();
    return scope&&host&&scope.hostEpoch===host?scope.repositories:null;
  };
  const read=async(host:Host,discover:boolean) => {
    const reply=await OperatorHost.postWrite(`${PM_DEFAULT_BRAIN_PATH}/read`,JSON.stringify(discover?{discover_brains:true}:{}));
    if(reply.status!==200)throw new Error("pm_default_brain_unavailable");
    if(props.host()!==host)throw new Error("host_changed");
    return decodePmDefaultBrainDiscovery(JSON.parse(reply.body));
  };
  let loaded:Host|null=null;
  const initialize=(host:Host)=>{
    loaded=host;
    environmentReturn=null;
    busy.set(false);failed.set(false);repo.set(null);newProject.set(false);completedProject.set(null);seats.set(null);discovery.set(null);done.set(false);pending=null;
    const attempt=++sequence;
    void read(host,false).then(async value=>{
      if(!live||sequence!==attempt||props.host()!==host)return;
      discovery.set(value);
      const saved=decodeCheckpoint(await Storage.getItem(CHECKPOINT).catch(()=>null));
      if(!live||sequence!==attempt||props.host()!==host)return;
      if(saved&&registered()?.some(row=>row.repository_id===saved.repo)){
        repo.set(saved.repo);
        if(saved.stage==="intro"&&value.brain!==null){done.set(true);completedProject.set(saved.repo);props.onReady(saved.repo);return;}
        // Resume by observing the real configuration and available inventory, never
        // replay a config mutation or launch a PM from a UI checkpoint.
        await choose(saved.repo);
      }else {
        if(saved)void saveCheckpoint(null);
        if(value.brain!==null)done.set(true);
      }
    },()=>{if(live&&sequence===attempt)failed.set(true);});
  };
  effect(()=>{
    const host=props.host();const skip=deferred();const eligible=registered()!==null;
    if(!host||skip!==false||!eligible||loaded===host)return;
    initialize(host);
  });
  const choose=async(id:string) => {
    const host=props.host();
    if(!host||busy()||pending||!registered()?.some(row=>row.repository_id===id))return;
    repo.set(id);failed.set(false);busy.set(true);
    const attempt=++sequence;
    try{
      const value=await read(host,true);
      if(!live||sequence!==attempt||props.host()!==host)return;
      discovery.set(value);
      if(value.brain!==null)await finish(id);
    }catch{if(live&&sequence===attempt)failed.set(true);}
    finally{if(live&&sequence===attempt)busy.set(false);}
  };
  const openFolder=createOpenRepository(props.store,props.host,id=>{if(live)void choose(id);});
  const finish=async(id:string)=>{
    const host=props.host(),attempt=sequence;
    if(!registered()?.some(row=>row.repository_id===id))return;
    pending=null;await saveCheckpoint({repo:id,stage:"seats"});
    if(live&&sequence===attempt&&props.host()===host&&registered()?.some(row=>row.repository_id===id))seats.set(id);
  };
  const apply=async(brain:PmBrainChoice) => {
    const host=props.host(),id=repo(),observed=discovery();
    if(!host||!id||!observed||busy()||!registered()?.some(row=>row.repository_id===id))return;
    busy.set(true);failed.set(false);
    const attempt=++sequence;
    try{
      // The backend independently revalidates an observed choice. Only an unresolved
      // previous write needs a new stored-only read; do not re-probe every runtime.
      const fresh=pending?await read(host,false):observed;
      if(!live||sequence!==attempt||props.host()!==host)return;
      if(pending)discovery.set({...observed,brain:fresh.brain,revision:fresh.revision});
      if(fresh.brain!==null){
        // Existing/default concurrent write is never replaced by onboarding.
        if(!pending||sameBrain(fresh.brain,pending.brain))await finish(id);
        else{pending=null;failed.set(true);}
        return;
      }
      if(pending&&pending.revision!==fresh.revision){pending=null;failed.set(true);return;}
      if(!pending&&!observed.choices.some(choice=>sameBrain(choice,brain))){pending=null;failed.set(true);return;}
      const request=pending??{id:OperatorHost.randomUuid(),revision:fresh.revision,brain,repo:id};
      pending=request;
      await saveCheckpoint({repo:id,stage:"brain"});
      if(!live||sequence!==attempt||props.host()!==host)return;
      const answer=await postDecodedWrite(`${PM_DEFAULT_BRAIN_PATH}/apply`,{
        expected_revision:request.revision,brain:{harness:request.brain.harness,model:request.brain.model},
      },decodePmDefaultBrainResult,request.id);
      if(!live||sequence!==attempt||props.host()!==host)return;
      if(answer.state==="ok"&&sameBrain(answer.value.brain,request.brain))await finish(request.repo);
      else{
        if(answer.state==="refused"&&definitiveRefusals.has(answer.error.code))pending=null;
        failed.set(true);
      }
    }catch{if(live&&sequence===attempt)failed.set(true);}
    finally{if(live&&sequence===attempt)busy.set(false);}
  };
  const skip=()=>{
    deferred.set(true);
    void Storage.setItem(DEFERRED,"yes").catch(()=>{});
  };
  const revisit=()=>{
    loaded=null;deferred.set(false);done.set(false);
    void Storage.setItem(DEFERRED,"no").catch(()=>{});
    props.store.navigate({workspace:"home",module:null,item:null});
  };
  const workspace=()=>props.store.location().workspace;
  const guidedWorkspace=()=>["home","pm","chat","board"].includes(workspace())&&props.store.code()===null;
  // The explicit Environment visit may install or repair a native runtime.
  // Re-observe the same project's choices when the user returns, without
  // choosing a brain, replaying an unresolved write, or resetting their draft.
  effect(()=>{
    const host=props.host(),id=repo(),guided=guidedWorkspace(),working=busy();
    if(!environmentReturn)return;
    if(host!==environmentReturn.host||id!==environmentReturn.repo||deferred()!==false||done()){
      environmentReturn=null;return;
    }
    if(!guided||working)return;
    environmentReturn=null;
    if(id&&!pending&&seats()===null&&discovery()?.brain===null)void choose(id);
  });
  const openEnvironment=()=>{
    const id=repo(),host=props.host();
    if(host&&id&&!pending&&seats()===null&&discovery()?.brain===null)environmentReturn={host,repo:id};
    props.store.navigate({workspace:"environment",module:null,item:null});
  };
  const visible=()=>!done()&&deferred()===false&&registered()!==null&&
    guidedWorkspace()&&
    (discovery()?.brain===null||failed()||seats()!==null);
  return <>
    <If when={workspace()==="environment"&&deferred()===true&&registered()!==null&& !done()}>
      <Button testID="pm-onboard-resume" variant="outline" size="sm" onPress={revisit}>{t("pm.onboard.resume")}</Button>
    </If>
    <If when={completedProject()!==null&&workspace()==="pm"&&props.store.code()===null}>
      <View class="px-4 pt-2 flex-row items-center gap-2">
        <Text class="flex-1 text-xs text-muted-foreground">{t("pm.onboard.connectorsOptional")}</Text>
        <Button testID="pm-onboard-connectors" size="sm" variant="outline" onPress={()=>props.store.navigate(toolsLocation("connectors"))}>{t("tools.tab.connectors")}</Button>
        <Button size="sm" variant="ghost" onPress={()=>completedProject.set(null)}>{t("pm.onboard.later")}</Button>
      </View>
    </If>
    <If when={visible()}>
      <Card testID="pm-onboarding" class="gap-2 m-4" size="sm">
        <Text role="header" class="text-base font-semibold text-foreground">{t("pm.onboard.title")}</Text>
        <If when={seats()!==null} else={<><If when={repo()===null} else={<>
          <Each of={[repo()!]} key={id=>id}>{id=><RepositoryConnectionStatus repositoryId={id()} origin={props.host()?.origin??null}/>}</Each>
          <Text class="text-sm text-muted-foreground">{t("pm.onboard.chooseBrain",{project:registeredLabel(props.store.repositories(),repo()!)})}</Text>
          <Scroll style={{maxHeight:220}}><Each of={[...(discovery()?.choices??[])].sort((a,b)=>Number(b.preferred)-Number(a.preferred))} key={choice=>JSON.stringify([choice.harness,choice.model])}>{choice=>
            <Button testID={`pm-onboard-brain-${choice().harness}-${choice().model}`} size="sm" variant="outline"
              disabled={busy()||(pending!==null&&!sameBrain(choice(),pending.brain))} onPress={()=>void apply(choice())}>{choice().harness}: {choice().model}{choice().preferred?` · ${t("pm.onboard.runtimeDefault")}`:""}</Button>
          }</Each></Scroll>
          <If when={(discovery()?.runtimes??[]).some(row=>!row.pm_connectable)}>
            <Text class="text-xs text-muted-foreground">{t("pm.onboard.otherRuntimes")}</Text>
            <Scroll style={{maxHeight:84}}>
              <Each of={(discovery()?.runtimes??[]).filter(row=>!row.pm_connectable)} key={row=>row.harness}>{row=>
                <Text class="text-xs text-muted-foreground">{row().harness} · {t(`pm.onboard.installation.${row().installation}`)}</Text>
              }</Each>
            </Scroll>
          </If>
          <If when={!busy()&&!failed()&&discovery()?.choices.length===0}>
            <Text class="text-sm text-muted-foreground">{t("pm.connect.noBrains")}</Text>
            <Button testID="pm-onboard-refresh-brains" size="sm" variant="outline" disabled={pending!==null} onPress={()=>{const id=repo();if(id)void choose(id);}}>{t("pm.refresh")}</Button>
          </If>
          <Button size="sm" variant="ghost" disabled={busy()||pending!==null} onPress={()=>{repo.set(null);failed.set(false);void saveCheckpoint(null);}}>{t("pm.onboard.back")}</Button>
        </>}>
          <Text class="text-sm text-muted-foreground">{t("pm.onboard.chooseProject")}</Text>
          <Scroll style={{maxHeight:180}}><Each of={registered()??[]} key={row=>row.repository_id}>{row=>
            <Button testID={`pm-onboard-project-${row().repository_id}`} size="sm" variant="outline" disabled={busy()} onPress={()=>void choose(row().repository_id)}>
              {registeredLabel(props.store.repositories(),row().repository_id)}
            </Button>
          }</Each></Scroll>
          <Button testID="pm-onboard-open-folder" size="sm" variant="outline" onPress={()=>void openFolder.pick()}>{t("openRepository.title")}</Button>
          <Button testID="pm-onboard-create-project" size="sm" variant="outline" onPress={()=>newProject.set(true)}>{t("newProject.title")}</Button>
          <NewProjectDialog open={newProject()} onOpenChange={newProject.set} createLocal={openFolder.create}/>
          <OpenRepositoryDialog flow={openFolder}/>
        </If>
        <If when={busy()}><Text class="text-xs text-muted-foreground">{t("ui.loading")}</Text></If>
        <If when={failed()}><Text class="text-xs text-warning-text">{t("pm.connect.recheck")}</Text>
          <Button testID="pm-onboard-retry" size="sm" variant="outline" disabled={busy()} onPress={()=>{
            const id=repo(),host=props.host();if(pending)void apply(pending.brain);else if(id)void choose(id);
            else if(host)initialize(host);
          }}>{t("pm.refresh")}</Button>
        </If>
        </>}>
          <PmOnboardingSeats origin={props.host()!.origin} choices={(discovery()?.runtimes??[]).flatMap(row=>row.seat_runtime===null?[]:row.seat_models.map(model=>({harness:row.seat_runtime!,model,preferred:false})))} onDone={()=>{const id=seats(),host=props.host(),attempt=sequence;if(id&&registered()?.some(row=>row.repository_id===id)){done.set(true);completedProject.set(id);void saveCheckpoint({repo:id,stage:"intro"}).then(()=>{if(live&&sequence===attempt&&props.host()===host&&registered()?.some(row=>row.repository_id===id)){seats.set(null);props.onReady(id);}});}}}/>
        </If>
        <View class="flex-row gap-2">
          <Button testID="pm-onboard-environment" size="sm" variant="outline" onPress={openEnvironment}>{t("nav.environment")}</Button>
          <Button testID="pm-onboard-defer" size="sm" variant="ghost" disabled={busy()} onPress={skip}>{t("pm.onboard.later")}</Button>
        </View>
      </Card>
    </If>
  </>;
}
