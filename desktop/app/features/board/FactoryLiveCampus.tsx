import { Canvas, pixelRatio, signal, Text, View } from "nsh";
import { t, type OperatorMessageKey } from "../../i18n";
import { campus as colors } from "../../theme/campus";
import { Button } from "../../ui";
import type { Point } from "./campus-layout";
import { drawLiveCampus, liveCampusHits, liveColors, pickLiveCampus } from "./campus-live-draw";
import type { CampusHit } from "./campus-draw";
import type { FactoryLiveRow } from "./factory-live";

export function FactoryLiveCampus(props:{readonly rows:readonly FactoryLiveRow[];readonly onOpen:(id:string)=>void}) {
  const zoom=signal(1),pan=signal<Point>({x:0,y:0});
  let touch:Point|null=null,startPan:Point={x:0,y:0},dragged=false,hits:CampusHit[]=[];
  const fit=()=>{dragged=false;zoom.set(1);pan.set({x:0,y:0});};
  return <View class="gap-2" testID="factory-live-campus">
    <View class="flex-row flex-wrap items-center gap-2">
      <Text testID="factory-live-count" class="font-semibold text-foreground">{t("factory.live.allProjects",{count:props.rows.length})}</Text>
      <Text class="text-xs text-muted-foreground">{t("factory.live.mapHint")}</Text>
    </View>
    <View class="relative h-120 rounded-lg overflow-hidden" style={{backgroundColor:colors.night}}>
      <Canvas testID="factory-live-map" class="flex-1"
        onTouchStart={e=>{startPan=pan();touch={x:e.pageX-startPan.x,y:e.pageY-startPan.y};dragged=false;}}
        onTouchMove={e=>{if(touch){const next={x:e.pageX-touch.x,y:e.pageY-touch.y};if(Math.hypot(next.x-startPan.x,next.y-startPan.y)>5)dragged=true;pan.set(next);}}}
        onTouchEnd={()=>{touch=null;}}
        onTouchCancel={()=>{touch=null;dragged=true;}}
        onPress={event=>{if(!event||dragged)return;const id=pickLiveCampus(hits,event.position);if(id)props.onOpen(id);}}
        draw={(cx,size)=>{
          const rows=props.rows, z=zoom(),p=pan();
          hits=liveCampusHits(rows,size.width,size.height,z,p);
          drawLiveCampus(cx,size.width,size.height,{rows,zoom:z,pan:p,density:pixelRatio(),labels:{home:t("campus.you"),other:t("campus.other"),unknown:t("factory.live.unknown"),pm:state=>t(`factory.live.pm.${state}` as OperatorMessageKey),workers:count=>count===null?t("factory.live.workersUnknown"):t("factory.live.workersCount",{count})}});
        }} />
      <View class="absolute bottom-2 left-2 flex-row items-center gap-1">
        <Button variant="secondary" size="icon-sm" testID="factory-live-minus" accessibilityLabel={t("board.map.zoomOut")} disabled={zoom()<=0.5} onPress={()=>zoom.update(v=>Math.max(0.5,v/1.25))}>−</Button>
        <Button variant="secondary" size="icon-sm" testID="factory-live-plus" accessibilityLabel={t("board.map.zoomIn")} disabled={zoom()>=12} onPress={()=>zoom.update(v=>Math.min(12,v*1.25))}>+</Button>
        <Button variant="secondary" size="sm" testID="factory-live-fit" onPress={fit}>{t("board.map.fit")}</Button>
      </View>
      <If when={!props.rows.length}><Text class="absolute inset-x-0 top-24 text-center text-sm" style={{color:colors.paper}}>{t("campus.empty")}</Text></If>
    </View>
    <View class="flex-row flex-wrap gap-3" testID="factory-live-legend">
      <Each of={(["active","waits","idle","stale","unknown"] as const)} key={key=>key}>{key=><View class="flex-row items-center gap-1"><View class="size-3 rounded-sm" style={{backgroundColor:liveColors[key()]}}/><Text class="text-xs text-muted-foreground">{t(`factory.live.legend.${key()}` as OperatorMessageKey)}</Text></View>}</Each>
      <Text class="text-xs text-muted-foreground">{t("factory.live.mapFacts")}</Text>
      <Text class="text-xs text-muted-foreground">{t("factory.live.pmLegend")}</Text>
    </View>
  </View>;
}
