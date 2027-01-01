import { signal, Text, View } from "nsh";
import { t } from "../../i18n";
import { Badge, Button, ScrollArea } from "../../ui";
import type { PmChat } from "./pm-chat-api";

/** A projection of the already loaded main PM Thread, never another native Session or history read. */
export function PmWorkerReports(props:{readonly chat:PmChat}) {
  const selected=signal<string|null>(null);
  const directory=()=>props.chat.unread()?null:props.chat.view()?.registered_workers??null;
  const current=()=>directory()?.threads.find(row=>row.thread_id===selected())??null;
  const reports=()=>props.chat.view()?.entries.filter(row=>current()!==null&&row.worker_thread_id===current()?.thread_id)??[];
  return (
    <View testID="pm-worker-directory" class="w-64 shrink-0 min-h-0 gap-2 border-l border-border pl-3">
      <Text class="text-sm font-medium text-foreground">{t("pm.workers.title")}</Text>
      <Text class="text-xs text-muted-foreground">{t("pm.workers.scope")}</Text>
      <If when={directory()} else={<Text testID="pm-worker-directory-unavailable" class="text-xs text-muted-foreground">{t("pm.workers.unavailable")}</Text>}>
        {(own)=>(
          <View class="flex-1 min-h-0 gap-2">
            <If when={own().truncated}><Text class="text-xs text-muted-foreground">{t("pm.workers.truncated")}</Text></If>
            <If when={own().threads.length===0}><Text class="text-xs text-muted-foreground">{t("pm.workers.none")}</Text></If>
            <ScrollArea class="flex-1 min-h-0">
              <Each of={own().threads} key={row=>row.thread_id}>{(worker)=>(
                <Button testID={`pm-worker-${worker().thread_id}`} variant={current()?.thread_id===worker().thread_id?"secondary":"ghost"} size="sm" class="h-auto items-start justify-start py-2"
                  onPress={()=>selected.set(worker().thread_id)}>
                  <View class="gap-1 min-w-0">
                    <Text class="text-xs text-foreground">{worker().issue===null?t("pm.workers.unassigned"):t("pm.workers.issue",{issue:worker().issue!})}</Text>
                    <Text class="text-xs text-muted-foreground font-mono">{worker().thread_id.slice(-8)}</Text>
                  </View>
                </Button>
              )}</Each>
              <If when={current()}>
                <View testID="pm-worker-report-pane" class="gap-2 border-t border-border pt-3">
                  <Text class="text-xs font-medium text-foreground">{t("pm.workers.reports")}</Text>
                  <Text class="text-xs text-muted-foreground">{t("pm.workers.pageOnly")}</Text>
                  <If when={reports().length===0}><Text testID="pm-worker-reports-empty" class="text-xs text-muted-foreground">{t("pm.workers.noReports")}</Text></If>
                  <Each of={reports()} key={row=>row.receipt.seq}>{(report)=>(
                    <View testID={`pm-worker-report-${report().receipt.seq}`} class="gap-1 py-1">
                      <Text class="text-xs text-foreground">{t("pm.thread.sequence",{seq:report().receipt.seq})}</Text>
                      <Badge variant="outline">{t(`pm.thread.state.${report().receipt.state}`)}</Badge>
                    </View>
                  )}</Each>
                </View>
              </If>
            </ScrollArea>
          </View>
        )}
      </If>
    </View>
  );
}
