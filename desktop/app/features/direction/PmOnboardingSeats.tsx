import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { SEAT_RUNTIMES, ROUTING_CLASSES, seatHostId, allSeatIds, getSeatConfig, isCurrentRoleSeatId, seatRequiresEnabledHost, type CurrentRoleSeatId, type SeatRuntime, type RoutingClass } from "@rh/core/board/seats-settings";
import { workerSeatId } from "@rh/core/board/worker-seat-id";
import type { PmBrainChoice } from "@rh/core/operator/pm-configuration";
import { addWorker, createSeatsSettingsForm, setPriority, setSeatModel, setSeatRuntime } from "../board/seats-api";
import { createAgentsSettingsForm, formLocked, runtimeRowOf, setEnabled } from "../settings/settings-api";
import { t } from "../../i18n";
import { Button } from "../../ui";
import { routeLine, seatName } from "../board/seat-words";

/** Optional local seat preferences; use the real settings form, its CAS and audit receipt. */
export function PmOnboardingSeats(props:{readonly origin:string;readonly choices:readonly PmBrainChoice[];readonly onDone:()=>void}) {
  const agents=createAgentsSettingsForm(()=>props.origin,()=>0,()=>0,()=>true);
  const form=createSeatsSettingsForm(()=>props.origin,()=>0,agents.saves,()=>true);
  const role=signal<CurrentRoleSeatId|null>(null), tier=signal<RoutingClass>("normal");
  const submitted=signal(false);
  let readRetries=0;
  effect(()=>{
    const view=agents.view();
    if(view.kind!=="ready"||view.settings.runtimes.reason!=="collection_pending"||readRetries>=3)return;
    const timer=setTimeout(()=>{readRetries++;agents.reload();},2_000);
    return ()=>clearTimeout(timer);
  });
  const settings=computed(()=>{const view=form.view();return view.kind==="ready"?view.settings:null;});
  const recommendationRank=(choice:PmBrainChoice)=>{const range=settings()?.ranges;const selected=role();const rank=(selected===null?undefined:range?.seats[selected])?.models.findIndex(model=>model.runtime===choice.harness&&model.model===choice.model)??-1;return rank<0?Number.MAX_SAFE_INTEGER:rank;};
  const recommended=(choice:PmBrainChoice)=>recommendationRank(choice)!==Number.MAX_SAFE_INTEGER;
  const configuredPriority=(choice:PmBrainChoice)=>{
    if(role()!==null)return recommendationRank(choice);
    const draft=form.draft();
    if(!draft)return Number.MAX_SAFE_INTEGER;
    return draft.routing[tier()].find(entry=>{const current=getSeatConfig(draft,entry.seat);return current?.runtime===choice.harness&&current.model===choice.model;})?.priority??Number.MAX_SAFE_INTEGER;
  };
  const discovered=computed(()=>props.choices.filter((choice):choice is PmBrainChoice&{harness:SeatRuntime}=>SEAT_RUNTIMES.some(id=>id===choice.harness)));
  const choices=computed(()=>discovered().filter(choice=>settings()?.ranges.runtimes.some(range=>range.enabled&&range.id===choice.harness)===true)
    .sort((a,b)=>configuredPriority(a)-configuredPriority(b)));
  const disabledRuntimes=computed(()=>[...new Set(discovered().map(choice=>choice.harness))].filter(runtime=>
    settings()?.ranges.runtimes.some(range=>range.id===runtime&&!range.enabled)===true));
  const enable=(runtime:SeatRuntime)=>{
    const host=seatHostId(runtime);
    if(formLocked(agents)||formLocked(form)||form.request()!==null||agents.changedElsewhere()||
      runtimeRowOf(agents,host)?.entry?.installation.kind!=="available")return;
    agents.edit(draft=>setEnabled(draft,host,true));
    agents.submit();
  };
  const roles=computed(()=>{const draft=form.draft();return draft?allSeatIds(draft).filter((id):id is CurrentRoleSeatId=>isCurrentRoleSeatId(id)&&getSeatConfig(draft,id)!==null):[];});
  // The section writer validates every seat. A fresh host may display the
  // shipped Codex gatekeeper even when only Claude is enabled (no pool cache).
  // Ask for an explicit replacement instead of persisting hidden defaults.
  const blockedSeats=computed(()=>{
    const draft=form.draft(),ranges=settings()?.ranges;
    if(!draft||!ranges)return [];
    return allSeatIds(draft).filter(id=>{
      const seat=getSeatConfig(draft,id);
      return seat!==null&&seatRequiresEnabledHost(id,seat)&&!ranges.runtimes.some(range=>range.id===seat.runtime&&range.enabled);
    });
  });
  const add=(choice:PmBrainChoice&{harness:SeatRuntime})=>{
    const selected=role(),ranges=settings()?.ranges;
    if(!ranges)return;
    form.edit(draft=>{
      if(selected!==null&&getSeatConfig(draft,selected)!==null){
        return setSeatModel(setSeatRuntime(draft,selected,choice.harness,ranges),selected,choice.model,ranges.agy_models);
      }
      const config={runtime:choice.harness,model:choice.model,effort:null};
      const id=workerSeatId(config);
      const existing=getSeatConfig(draft,id);
      // A derived ID can group model versions; never silently replace an existing model.
      if(existing&& (existing.runtime!==config.runtime||existing.model!==config.model))return draft;
      if(draft.routing[tier()].some(entry=>entry.seat===id))return draft;
      return addWorker(draft,tier(),config,Math.max(0,...draft.routing[tier()].map(entry=>entry.priority))+1);
    });
  };
  effect(()=>{if(submitted()&&form.save().kind==="saved")props.onDone();});
  return <View testID="pm-onboard-seats" class="gap-2">
    <Text class="text-sm text-muted-foreground">{t("pm.onboard.seatsHint")}</Text>
    <If when={settings()} else={<Text class="text-xs text-muted-foreground">{t(form.view().kind==="unavailable"?"settings.failed.title":"ui.loading")}</Text>}>
      <View class="flex-row flex-wrap gap-1">
        <Button testID="pm-onboard-seat-workers" size="xs" variant={role()===null?"secondary":"outline"} disabled={formLocked(form)} onPress={()=>role.set(null)}>{t("pm.onboard.workers")}</Button>
        <Each of={roles()} key={id=>id}>{id=><Button testID={`pm-onboard-role-${id()}`} size="xs" variant={role()===id()?"secondary":"outline"} disabled={formLocked(form)} onPress={()=>role.set(id())}>{seatName(id(),getSeatConfig(form.draft()!,id()))}</Button>}</Each>
      </View>
      <Each of={blockedSeats()} key={id=>id}>{id=><View class="flex-row items-center gap-1" testID={`pm-onboard-blocked-${id()}`}>
        <Text class="flex-1 text-xs text-warning-text">{t("pm.onboard.seatNeedsChoice",{seat:seatName(id(),getSeatConfig(form.draft()!,id())),runtime:t(`seats.runtime.${getSeatConfig(form.draft()!,id())!.runtime}`)})}</Text>
        <If when={isCurrentRoleSeatId(id())}><Button testID={`pm-onboard-replace-${id()}`} size="xs" variant="outline" disabled={formLocked(form)}
          onPress={()=>{const selected=id();if(isCurrentRoleSeatId(selected))role.set(selected);}}>{t("pm.onboard.chooseSeatReplacement")}</Button></If>
      </View>}</Each>
      <If when={role()===null}>
        <View class="flex-row gap-1 flex-wrap">
          <Each of={ROUTING_CLASSES} key={id=>id}>{id=><Button size="xs" variant={tier()===id()?"secondary":"outline"} disabled={formLocked(form)} onPress={()=>tier.set(id())}>{t(`seats.routing.${id()}`)}</Button>}</Each>
        </View>
      </If>
      <Each of={disabledRuntimes()} key={runtime=>runtime}>{runtime=><View class="gap-1">
        <Text class="text-xs text-muted-foreground">{t("pm.onboard.seatRuntimeDisabled",{runtime:runtime()})}</Text>
        <If when={agents.view().kind==="ready"}><Button testID={`pm-onboard-enable-${runtime()}`} size="sm" variant="outline"
          disabled={formLocked(agents)||formLocked(form)||form.request()!==null||agents.changedElsewhere()||runtimeRowOf(agents,seatHostId(runtime()))?.entry?.installation.kind!=="available"}
          onPress={()=>enable(runtime())}>{t("pm.onboard.enableRuntime",{runtime:runtime()})}</Button></If>
      </View>}</Each>
      <If when={disabledRuntimes().length>0&&form.request()!==null}>
        <Button size="sm" variant="outline" disabled={formLocked(form)} onPress={form.discard}>{t("pm.onboard.discardSeats")}</Button>
      </If>
      <If when={disabledRuntimes().length>0}>
        <Text class="text-xs text-muted-foreground">{t("pm.onboard.checkingRuntimes")}</Text>
        <Button size="sm" variant="ghost" disabled={formLocked(agents)||formLocked(form)} onPress={()=>{readRetries=0;agents.reload();form.reload();}}>{t("pm.refresh")}</Button>
      </If>
      <If when={agents.save().kind!=="idle"&&agents.save().kind!=="saved"&&agents.save().kind!=="saving"}>
        <Text class="text-xs text-warning-text">{t("pm.connect.recheck")}</Text>
        <Button size="sm" variant="outline" onPress={agents.reload}>{t("pm.refresh")}</Button>
      </If>
      <Scroll style={{maxHeight:120}}><Each of={choices()} key={choice=>JSON.stringify([choice.harness,choice.model])}>{choice=>
        <Button testID={`pm-onboard-seat-${choice().harness}-${choice().model}`} size="sm" variant="outline" disabled={formLocked(form)||formLocked(agents)}
          onPress={()=>add(choice())}>{routeLine({runtime:choice().harness,model:choice().model,effort:null})}{recommended(choice())?` · ${t("pm.onboard.recommended")}`:""}</Button>
      }</Each></Scroll>
      <If when={role()===null} else={<Text class="text-xs text-muted-foreground">{getSeatConfig(form.draft()!,role()!)?routeLine(getSeatConfig(form.draft()!,role()!)!):t("ui.select")}</Text>}>
        <Each of={form.draft()?.routing[tier()]??[]} key={entry=>entry.seat}>{entry=><View class="flex-row items-center gap-1">
          <Text class="flex-1 text-xs text-foreground">{entry().priority} · {getSeatConfig(form.draft()!,entry().seat)?routeLine(getSeatConfig(form.draft()!,entry().seat)!):entry().seat}</Text>
          <Button size="xs" variant="ghost" disabled={formLocked(form)||entry().priority<=1} onPress={()=>form.edit(s=>setPriority(s,tier(),entry().seat,entry().priority-1))}>↑</Button>
          <Button size="xs" variant="ghost" disabled={formLocked(form)} onPress={()=>form.edit(s=>setPriority(s,tier(),entry().seat,entry().priority+1))}>↓</Button>
          <Button size="xs" variant="ghost" disabled={formLocked(form)} onPress={()=>form.edit(s=>setPriority(s,tier(),entry().seat,null))}>×</Button>
        </View>}</Each>
      </If>
    </If>
    <If when={form.save().kind!=="idle"&&form.save().kind!=="saving"&&form.save().kind!=="saved"}>
      <Text class="text-xs text-warning-text">{t("pm.connect.recheck")}</Text>
      <Button size="sm" variant="outline" onPress={form.reload}>{t("pm.refresh")}</Button>
    </If>
    <View class="flex-row gap-2">
      <Button testID="pm-onboard-seats-save" size="sm" disabled={blockedSeats().length>0||form.request()===null||formLocked(form)||formLocked(agents)||form.changedElsewhere()} onPress={()=>{submitted.set(true);form.submit();}}>{t("pm.onboard.saveSeats")}</Button>
      <Button testID="pm-onboard-seats-skip" size="sm" variant="ghost" disabled={form.save().kind==="saving"||agents.save().kind==="saving"} onPress={props.onDone}>{t("pm.onboard.skipSeats")}</Button>
    </View>
  </View>;
}
