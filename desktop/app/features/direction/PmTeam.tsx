import { batch, computed, effect, signal, Text, untracked, View, type Accessor } from "nsh";
import { ROUTING_CLASSES, SEAT_RUNTIMES, seatHostId, type CurrentRoleSeatId, type SeatRuntime } from "@rh/core/board/seats-settings";
import type { PmBrainChoice } from "@rh/core/operator/pm-configuration";
import { createSeatsSettingsForm } from "../board/seats-api";
import { PixelArt } from "../board/PixelArt";
import { routeLine } from "../board/seat-words";
import { createAgentsSettingsForm, formLocked, runtimeRowOf, setEnabled } from "../settings/settings-api";
import { t, type OperatorMessageKey } from "../../i18n";
import { Button, Card, ChoiceCard, Icon, ItemSeparator, Select, Spinner } from "../../ui";
import { agentArt, agentName } from "./PmWelcome";
import { enabledRoutes, isTier, routeOf, sameRoute, seatBlocked, seatOf, suggestedPicks, teamWith, workerFits, type TeamPicks, type TeamRoute, type TeamSlot } from "./pm-team";

const TIER_WORDS = {
  deep: "seats.routing.deepHint", normal: "seats.routing.normalHint", fast: "seats.routing.fastHint", frontend: "seats.routing.frontendHint",
} as const satisfies Record<string, OperatorMessageKey>;
const keyOf = (route: TeamRoute) => JSON.stringify([route.runtime, route.model]);

/** Who writes and who checks. It uses the real settings form with its revision check, and writes only on `save` or `enable`. */
export function createPmTeam(origin:Accessor<string>,choices:Accessor<readonly PmBrainChoice[]>) {
  const agents=createAgentsSettingsForm(origin,()=>0,()=>0,()=>true);
  const form=createSeatsSettingsForm(origin,()=>0,agents.saves,()=>true);
  const picks=signal<TeamPicks>({});
  const each=signal(false),submitted=signal(false);
  let readRetries=0;
  effect(()=>{
    const view=agents.view();
    if(view.kind!=="ready"||view.settings.runtimes.reason!=="collection_pending"||readRetries>=3)return;
    const timer=setTimeout(()=>{readRetries++;agents.reload();},2_000);
    return ()=>clearTimeout(timer);
  });
  const ranges=computed(()=>{const view=form.view();return view.kind==="ready"?view.settings.ranges:null;});
  const routes=computed(()=>{const range=ranges();return range?enabledRoutes(choices(),range):[];});
  // The draft is always the saved team plus the visible picks, so a newer read or a new runtime keeps them.
  effect(()=>{
    const base=form.base(),range=ranges(),chosen=picks(),available=routes();
    if(!base||!range||formLocked(agents)||submitted())return;
    untracked(()=>{
      const {revision:_revision,...saved}=base;
      form.edit(()=>teamWith(saved,range,{...suggestedPicks(saved,range,available),...chosen}));
    });
  });
  const draft=()=>form.draft();
  /** Installed runtimes that may not take a seat yet. */
  const off=computed(()=>SEAT_RUNTIMES.filter(id=>choices().some(choice=>choice.harness===id)&&
    ranges()?.runtimes.some(row=>row.id===id&&!row.enabled)===true));
  const locked=()=>formLocked(form)||formLocked(agents);
  const canJoin=(id:SeatRuntime)=>!locked()&&!agents.changedElsewhere()&&runtimeRowOf(agents,seatHostId(id))?.entry?.installation.kind==="available";
  const enable=(runtime:SeatRuntime)=>{
    const host=seatHostId(runtime);
    if(!canJoin(runtime))return;
    // Both forms write one file. The seat draft comes back from the picks after the runtime is on.
    form.discard();
    agents.edit(current=>setEnabled(current,host,true));
    agents.submit();
  };
  const blocked=()=>{const seats=draft(),range=ranges();return seats!==null&&range!==null&&(["gatekeeper","gatekeeper-fallback","gatekeeper-light","reviewer"] as const).some(id=>seatBlocked(seats,range,id));};
  const oneWriter=()=>{const seats=draft();return seats!==null&&ROUTING_CLASSES.every(tier=>sameRoute(routeOf(seats,tier),routeOf(seats,"normal")));};
  const pick=(slots:readonly TeamSlot[],route:TeamRoute)=>picks.update(now=>({...now,...Object.fromEntries(slots.map(slot=>[slot,route]))}));
  const unsure=()=>form.changedElsewhere()||[form.save().kind,agents.save().kind].some(kind=>!["idle","saving","saved"].includes(kind));
  const retry=()=>batch(()=>{submitted.set(false);agents.reload();form.reload();});
  /** Nobody may take a seat yet, so the question is who joins. */
  const teamless=()=>ranges()!==null&&routes().length===0&&off().length>0;
  const changed=()=>form.request()!==null;
  let settled:((saved:boolean)=>void)|null=null;
  effect(()=>{
    const kind=form.save().kind;
    if(!submitted()||settled===null||kind==="idle"||kind==="saving")return;
    const tell=settled;settled=null;tell(kind==="saved");
  });
  /** False when the result is not a saved team. Without a change there is nothing to write. */
  const save=():Promise<boolean>=>changed()?new Promise(resolve=>{settled=resolve;submitted.set(true);form.submit();}):Promise.resolve(true);
  return {agents,form,picks,each,ranges,routes,draft,off,locked,canJoin,enable,blocked,oneWriter,pick,unsure,retry,teamless,changed,save,
    saving:()=>form.save().kind==="saving"||agents.save().kind==="saving"};
}
export type PmTeamState=ReturnType<typeof createPmTeam>;

interface Row {readonly id:string;readonly label:OperatorMessageKey;readonly slots:readonly TeamSlot[]}

/** Who writes and who checks, in one line. Null while it is not known. */
export function teamPeople(team:PmTeamState):{readonly writer:SeatRuntime;readonly checker:SeatRuntime}|null {
  const seats=team.draft();
  const writer=seats&&seatOf(seats,"normal"),checker=seats&&seatOf(seats,"gatekeeper");
  return writer&&checker?{writer:writer.runtime,checker:checker.runtime}:null;
}

/** The team as rows: the work in plain words, who does it, and a choice. */
export function PmTeam(props:{readonly team:PmTeamState}) {
  const {form,agents,each,ranges,routes,draft,off,locked,canJoin,enable,oneWriter,pick}=props.team;
  const rows=computed(():readonly Row[]=>{
    const seats=draft(),base=form.base(),range=ranges();
    if(!seats||!base||!range)return [];
    const reviewer=(id:CurrentRoleSeatId):Row=>({id,label:`seats.${id}.duty`,slots:[id]});
    return [
      ...(each()||!oneWriter()?ROUTING_CLASSES.map((id):Row=>({id,label:TIER_WORDS[id],slots:[id]})):[{id:"writers",label:"pm.onboard.writers",slots:ROUTING_CLASSES} as const]),
      reviewer("gatekeeper"),reviewer("reviewer"),
      // The quiet reviewers show with the rest, or when they cannot stay as they are.
      ...(["gatekeeper-fallback","gatekeeper-light"] as const).filter(id=>seats[id]!==null&&(each()||seatBlocked(base,range,id))).map(reviewer),
    ];
  });
  return <View testID="pm-team" class="w-full items-center gap-4">
    <If when={ranges()} else={<If when={form.view().kind==="unavailable"} else={<Spinner label={t("ui.loading")}/>}>
      <Text class="text-center text-sm text-muted-foreground">{t("settings.failed.title")}</Text>
    </If>}>
      <If when={routes().length>0}>
        <Card class="w-full gap-0 p-0 overflow-hidden">
          <Each of={rows()} key={row=>row.id}>{(row,index)=>{
            const seat=()=>{const seats=draft();return seats?seatOf(seats,row().slots[0]!):null;};
            const route=()=>{const seats=draft();return seats?routeOf(seats,row().slots[0]!):null;};
            const items=()=>{
              const saved=form.base(),now=route();
              const open=routes().filter(option=>!row().slots.some(isTier)||!saved||workerFits(saved,option));
              const list=now&&!open.some(option=>sameRoute(option,now))?[now,...open]:open;
              const words=list.map(option=>routeLine({...option,effort:null}));
              return list.map((option,n)=>({value:keyOf(option),title:words.filter(word=>word===words[n]).length>1?`${option.model} · ${agentName(seatHostId(option.runtime))}`:words[n]!}));
            };
            return <>
              <If when={index()>0}><ItemSeparator/></If>
              <View class="flex-row items-center gap-4 px-4 py-3">
                <View class="size-9 shrink-0 items-center justify-center">
                  <If when={seat()?agentArt(seatHostId(seat()!.runtime)):null}>{name=><PixelArt name={name()}/>}</If>
                </View>
                <Text class="flex-1 min-w-0 text-sm font-medium text-strong">{t(row().label)}</Text>
                <Select testID={`pm-onboard-team-${row().id}`} class="w-60" size="sm" disabled={locked()}
                  accessibilityLabel={t(row().label)} items={items()} value={route()?keyOf(route()!):null} placeholder={t("ui.select")}
                  onValueChange={value=>{const next=routes().find(option=>keyOf(option)===value);if(next)pick(row().slots,next);}}/>
              </View>
            </>;
          }}</Each>
        </Card>
      </If>
      <If when={routes().length===0&&agents.view().kind==="ready"}>
        <View class="flex-row flex-wrap justify-center gap-3">
          <Each of={off()} key={id=>id}>{id=><ChoiceCard testID={`pm-onboard-enable-${id()}`} class="h-40 w-36 items-center justify-between px-2 py-4"
            disabled={!canJoin(id())} accessibilityLabel={t("pm.onboard.enableRuntime",{runtime:agentName(seatHostId(id()))})} onPress={()=>enable(id())}>
            <View class="h-16 items-center justify-end"><If when={agentArt(seatHostId(id()))}>{name=><PixelArt name={name()} scale={2}/>}</If></View>
            <Text class="line-clamp-1 text-sm font-semibold text-strong">{agentName(seatHostId(id()))}</Text>
            <View class="flex-row items-center gap-1"><Icon name="plus" class="size-3.5 text-brand-text"/><Text class="text-xs font-medium text-brand-text">{t("pm.onboard.join")}</Text></View>
          </ChoiceCard>}</Each>
        </View>
      </If>
      <If when={routes().length>0}><View class="flex-row flex-wrap items-center justify-center gap-2">
        <If when={!each()&&oneWriter()}>
          <Button testID="pm-onboard-team-each" size="sm" variant="ghost" onPress={()=>each.set(true)}>{t("pm.onboard.eachTask")}</Button>
        </If>
        <If when={agents.view().kind==="ready"}>
          <Each of={off()} key={id=>id}>{id=><Button testID={`pm-onboard-enable-${id()}`} size="sm" variant="ghost"
            loading={agents.save().kind==="saving"} disabled={!canJoin(id())}
            onPress={()=>enable(id())}><Icon name="plus"/>{t("pm.onboard.enableRuntime",{runtime:agentName(seatHostId(id()))})}</Button>}</Each>
        </If>
      </View></If>
    </If>
  </View>;
}
