import { cleanup, computed, effect, signal, Storage, Text, untracked, View, type Accessor } from "nsh";
import { OperatorHost } from "repo-harness-native";
import { PM_DEFAULT_BRAIN_PATH, decodePmDefaultBrainDiscovery, decodePmDefaultBrainResult, type PmDefaultBrainDiscovery } from "@rh/core/operator/pm-default-brain";
import type { PmBrainChoice } from "@rh/core/operator/pm-configuration";
import type { OperatorStore } from "../../api/client";
import { registeredLabel } from "../../api/reads";
import { postDecodedWrite } from "../../api/write-result";
import { t } from "../../i18n";
import { createOpenRepository, OpenRepositoryDialog } from "../../shell/OpenRepository";
import { PmOnboardingSeats } from "./PmOnboardingSeats";
import { configuredPm } from "./pm-configured";
import { NewProjectDialog } from "../../shell/NewProjectDialog";
import { toolsLocation } from "../../api/location";
import { PixelArt } from "../board/PixelArt";
import type { HomeView } from "../home/home-view";
import { Button, ChoiceCard, Select, Skeleton } from "../../ui";
import { PmProjectPicker } from "./PmProjectPicker";
import { agentArt, agentName, modelName, PmWelcome } from "./PmWelcome";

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

/** The first conversation is a project, then an observed PM, then its team: one question at a time. No agent runs here. */
export function PmOnboarding(props:{readonly store:OperatorStore;readonly host:Accessor<Host|null>;readonly home:HomeView|null;
  /** The questions own the screen: the page under them waits. */
  readonly onShown?:(shown:boolean)=>void;
  readonly onReady:(id:string)=>void}) {
  const deferred=signal<boolean|null>(null), discovery=signal<PmDefaultBrainDiscovery|null>(null);
  const repo=signal<string|null>(null), busy=signal(false), failed=signal(false), done=signal(false), seats=signal<string|null>(null);
  const newProject=signal(false), completedProject=signal<string|null>(null), saving=signal(false), picked=signal<PmBrainChoice|null>(null);
  const settled=signal(false), own=signal<{readonly id:string;readonly pm:boolean}|null>(null);
  let live=true, sequence=0, pending:Pending|null=null;
  let environmentReturn:{readonly host:Host;readonly repo:string}|null=null;
  /** The agents of this computer are the same for each project, so one look is enough. */
  let looked=false;
  const workspace=()=>props.store.location().workspace;
  const guidedWorkspace=()=>["home","pm","chat","board"].includes(workspace())&&props.store.code()===null;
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
  const asking=computed(()=>settled()&&discovery()?.brain===null&&deferred()===false&&!done());
  // A project with its own PM has had its first conversation, so its page is not covered.
  effect(()=>{
    const id=props.store.selectedRepoId(),host=props.host();
    if(!asking()||!host||id===null)return;
    let stopped=false;
    void configuredPm(id).then(pm=>{if(!stopped&&live&&props.host()===host)own.set({id,pm});});
    return ()=>{stopped=true;};
  });
  /** Null while it is not known. */
  const hasPm=():boolean|null=>{const id=props.store.selectedRepoId();return id===null?false:own()?.id===id?own()!.pm:null;};
  /** The project that is already open, or the only one: nobody has to choose it again. */
  const openProject=computed(()=>{
    const rows=registered(),at=props.store.location().workspace;
    const open=at==="pm"?props.store.selectedRepoId():at==="chat"?props.store.conversationRepoId():null;
    return rows?.find(row=>row.repository_id===open)?.repository_id??(rows?.length===1?rows[0]!.repository_id:null);
  });
  let loaded:Host|null=null;
  const initialize=(host:Host)=>{
    loaded=host;
    environmentReturn=null;
    saving.set(false);picked.set(null);busy.set(false);failed.set(false);repo.set(null);newProject.set(false);completedProject.set(null);seats.set(null);discovery.set(null);done.set(false);pending=null;
    settled.set(false);own.set(null);looked=false;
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
        settled.set(true);
        await choose(openProject()??saved.repo);
      }else {
        if(saved)void saveCheckpoint(null);
        if(value.brain!==null)done.set(true);
        settled.set(true);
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
    repo.set(id);failed.set(false);busy.set(true);looked=true;
    const attempt=++sequence;
    try{
      const value=await read(host,true);
      if(!live||sequence!==attempt||props.host()!==host)return;
      discovery.set(value);
      looked=value.choices.length>0;
      if(value.brain!==null)await finish(id);
    }catch{if(live&&sequence===attempt){looked=false;failed.set(true);}}
    finally{if(live&&sequence===attempt)busy.set(false);}
  };
  const start=computed(()=>asking()&&hasPm()===false?openProject():null);
  const ask=(id:string)=>{if(looked&&!failed())repo.set(id);else void choose(id);};
  // The open project is the answer, and a press on another one in the sidebar is the same answer as its card.
  // Follow a new sidebar answer even while discovery is busy. Consume it once
  // on idle: a failed or empty discovery must not become a retry loop, and Back
  // must not immediately select the same project again.
  let observedOpen:string|null=null, waitingOpen:string|null=null;
  effect(()=>{
    const open=start(),working=busy();
    untracked(()=>{
      if(open!==observedOpen){observedOpen=open;waitingOpen=open;}
      if(working||waitingOpen===null)return;
      const next=waitingOpen;
      waitingOpen=null;
      // The explicit Environment return owns this same-project inventory refresh.
      if(environmentReturn?.repo===next&&environmentReturn.host===props.host())return;
      if(!(next===repo()&&looked)&&!pending)ask(next);
    });
  });
  // Environment may have installed or repaired a native runtime. Re-observe
  // only the same project's inventory on return; never choose a brain or
  // replay an unresolved write merely because a page changed.
  effect(()=>{
    const host=props.host(),id=repo(),guided=guidedWorkspace(),working=busy(),open=openProject();
    if(!environmentReturn)return;
    if(host!==environmentReturn.host||id!==environmentReturn.repo||deferred()!==false||done()){
      environmentReturn=null;return;
    }
    if(!guided||working)return;
    environmentReturn=null;
    if(open!==null&&open!==id)return;
    if(id&&!pending&&seats()===null&&discovery()?.brain===null)void choose(id);
  });
  const openEnvironment=()=>{
    const id=repo(),host=props.host();
    if(host&&id&&!pending&&seats()===null&&discovery()?.brain===null)environmentReturn={host,repo:id};
    props.store.navigate({workspace:"environment",module:null,item:null});
  };
  const pick=(id:string)=>{
    if(busy()||pending)return;
    const known=start()===id;
    repo.set(id);
    // The title bar names the same project as the question. A project that has a PM opens on it.
    if(known)ask(id);else props.store.openProjectPm(id);
  };
  const openFolder=createOpenRepository(props.store,props.host,id=>{if(live)pick(id);});
  const finish=async(id:string)=>{
    const host=props.host(),attempt=sequence;
    if(!registered()?.some(row=>row.repository_id===id))return;
    pending=null;await saveCheckpoint({repo:id,stage:"seats"});
    if(live&&sequence===attempt&&props.host()===host&&registered()?.some(row=>row.repository_id===id))seats.set(id);
  };
  const apply=async(brain:PmBrainChoice) => {
    const host=props.host(),id=repo(),observed=discovery();
    if(!host||!id||!observed||busy()||!registered()?.some(row=>row.repository_id===id))return;
    busy.set(true);saving.set(true);failed.set(false);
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
    finally{if(live&&sequence===attempt){busy.set(false);saving.set(false);}}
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
  const visible=()=>{
    const at=workspace(),seen=discovery();
    if(done()||deferred()!==false||registered()===null||props.store.code()!==null)return false;
    if(!guidedWorkspace())return false;
    if(seats()!==null)return true;
    // Without the first read nobody knows that a PM is missing, so only the PM's own pages say that it failed.
    if(seen===null)return failed()&&(at==="pm"||at==="chat");
    if(seen.brain!==null)return failed();
    return settled()&&(hasPm()===false||hasPm()===null&&repo()!==null);
  };
  effect(()=>{const shown=visible();untracked(()=>props.onShown?.(shown));});

  const label=(id:string)=>registeredLabel(props.store.repositories(),id);
  const choices=()=>[...(discovery()?.choices??[])].sort((a,b)=>Number(b.preferred)-Number(a.preferred));
  const people=()=>[...new Set(choices().map(choice=>choice.harness))];
  const modelsOf=(harness:string)=>choices().filter(choice=>choice.harness===harness);
  /** An unconfirmed write keeps its own answer until the next read settles it. */
  const held=()=>{busy();failed();return pending?.brain??null;};
  const answer=()=>held()??choices().find(choice=>sameBrain(picked(),choice))??choices()[0]??null;
  const nobody=()=>!busy()&&!failed()&&repo()!==null&&choices().length===0;
  const teamless=signal(false);
  const retry=()=>{
    const id=repo(),host=props.host();
    if(pending)void apply(pending.brain);else if(id)void choose(id);else if(host)initialize(host);
  };
  const title=()=>seats()!==null?t(teamless()?"pm.onboard.joinTitle":"pm.onboard.teamTitle")
    :repo()!==null?t(nobody()?"pm.onboard.nobodyTitle":"pm.onboard.brainTitle",{project:label(repo()!)})
    :t(registered()?.length===0?"pm.onboard.firstTitle":"pm.onboard.projectTitle");
  const subtitle=()=>seats()!==null?null
    :repo()!==null?(busy()&&choices().length===0?t("pm.onboard.looking"):nobody()?t("pm.onboard.nobodyBody"):(registered()?.length??0)>1?t("pm.onboard.brainBody"):null)
    :t("pm.onboard.projectBody");

  const seatsDone=()=>{
    const id=seats(),host=props.host(),attempt=sequence;
    if(!id||!registered()?.some(row=>row.repository_id===id))return;
    done.set(true);completedProject.set(id);
    void saveCheckpoint({repo:id,stage:"intro"}).then(()=>{
      if(live&&sequence===attempt&&props.host()===host&&registered()?.some(row=>row.repository_id===id)){seats.set(null);props.onReady(id);}
    });
  };

  const trouble=()=><If when={failed()}>
    <Text role="alert" class="text-center text-sm text-warning-text">{t(held()!==null?"pm.onboard.unsure":"pm.onboard.unread")}</Text>
    <Button testID="pm-onboard-retry" size="lg" loading={busy()} disabled={busy()} onPress={retry}>{t("pm.onboard.retry")}</Button>
  </If>;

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
      <PmWelcome testID="pm-onboarding" title={title()} subtitle={subtitle()}
        aside={<Button testID="pm-onboard-defer" size="sm" variant="ghost" disabled={saving()} onPress={skip}>{t("pm.onboard.later")}</Button>}>
        <If when={seats()===null} else={
          <PmOnboardingSeats origin={props.host()!.origin} onTeamless={teamless.set} onDone={seatsDone}
            choices={(discovery()?.runtimes??[]).flatMap(row=>row.seat_runtime===null?[]:row.seat_models.map(model=>({harness:row.seat_runtime!,model,preferred:false})))}/>}>
          <If when={repo()!==null} else={
            <PmProjectPicker repositories={registered()??[]} activity={props.store.devActivity()} reported={props.home?.repositories??[]} open={props.store.selectedRepoId()}
              disabled={busy()} onPick={pick} onOpenFolder={()=>void openFolder.pick()} onNewProject={()=>newProject.set(true)}/>}>
            <If when={people().length>0} else={<If when={busy()}>
              <View class="flex-row justify-center gap-3"><Skeleton class="h-32 w-36"/><Skeleton class="h-32 w-36"/><Skeleton class="h-32 w-36"/></View>
            </If>}>
              <View testID="pm-onboard-brains" class={`flex-row flex-wrap justify-center ${people().length>4?"gap-2":"gap-3"} ${people().length===6?"max-w-96 xl:max-w-none":""}`}>
                <Each of={people()} key={id=>id}>{id=>{
                  const chosen=()=>answer()?.harness===id();
                  return <ChoiceCard testID={`pm-onboard-brain-${id()}`} class={`h-32 items-center justify-between px-2 py-4 ${people().length>4?"w-28":"w-36"}`}
                    selected={chosen()} disabled={busy()||held()!==null&&!chosen()} accessibilityLabel={agentName(id())}
                    onPress={()=>{if(!chosen())picked.set(modelsOf(id())[0]!);}}>
                    <View class="h-16 items-center justify-end">
                      <If when={agentArt(id())}>{name=><PixelArt name={name()} scale={2}/>}</If>
                    </View>
                    <Text class="line-clamp-1 text-sm font-semibold text-strong">{agentName(id())}</Text>
                  </ChoiceCard>;
                }}</Each>
              </View>
              <If when={answer()!==null&&modelsOf(answer()!.harness).length>1} else={
                <View class="h-9 items-center justify-center"><Text class="text-sm text-muted-foreground">{answer()?modelName(answer()!,[answer()!.model]):""}</Text></View>}>
                <Select testID="pm-onboard-brain-model" class="w-60" disabled={busy()||held()!==null} accessibilityLabel={t("pm.onboard.model")}
                  value={answer()!.model} items={modelsOf(answer()!.harness).map((choice,_n,all)=>({value:choice.model,title:modelName(choice,all.map(row=>row.model))}))}
                  onValueChange={model=>{const next=modelsOf(answer()!.harness).find(choice=>choice.model===model);if(next)picked.set(next);}}/>
              </If>
            </If>
            <View class="items-center gap-3">
              <If when={!failed()&&answer()!==null}>
                <Button testID="pm-onboard-brain-use" size="lg" loading={saving()} disabled={busy()} onPress={()=>void apply(answer()!)}>{t("pm.onboard.useBrain",{name:agentName(answer()!.harness)})}</Button>
              </If>
              <If when={nobody()}>
                <Button testID="pm-onboard-environment" size="lg" onPress={openEnvironment}>{t("pm.onboard.toEnvironment")}</Button>
                <Button testID="pm-onboard-look-again" size="sm" variant="ghost" onPress={()=>void choose(repo()!)}>{t("pm.onboard.retry")}</Button>
              </If>
              {trouble()}
              <If when={(registered()?.length??0)>0}>
                <Button testID="pm-onboard-back" size="sm" variant="ghost" disabled={busy()||held()!==null} onPress={()=>{repo.set(null);failed.set(false);void saveCheckpoint(null);}}>{t("pm.onboard.back")}</Button>
              </If>
            </View>
          </If>
          <If when={repo()===null}>{trouble()}</If>
          <NewProjectDialog open={newProject()} onOpenChange={newProject.set} createLocal={openFolder.create}/>
          <OpenRepositoryDialog flow={openFolder}/>
        </If>
      </PmWelcome>
    </If>
  </>;
}
