import { OperatorHost } from "repo-harness-native";
import type { PmApprovalReceipt } from "@rh/core/board/pm-native-approval";
import { PM_CHAT_TEXT_MAX_CHARS } from "@rh/core/board/mailbox";
import { cleanup, signal, List, Scroll, openUrl, platform, Text, View } from "nsh";
import { decodePmUnknownDispositionTarget, PM_UNKNOWN_DISPOSITION, type PmInputReceipt, type PmThreadEntry, type PmInputEffects, type PmInputDistillation, type PmInputSettlement, type PmUnknownDispositionPreview } from "@rh/core/board/pm-input-result";
import { boardContext } from "@rh/core/operator/pm-chat";
import { FEATURE_LABEL_PREFIX } from "@rh/core/operator/feature-tree-view";
import { GOAL, type BoardEntry, type BoardNote, type DirectionBoard } from "@rh/core/operator/whiteboard";
import { refusalText } from "../../api/refusal-text";
import type { OperatorWriteFailure } from "../../api/write-result";
import { CopyButton } from "../../components/CommandLine";
import { ExternalLink } from "../../components/ExternalLink";
import { t, type OperatorMessageKey } from "../../i18n";
import {
  Alert,
  AlertTitle,
  Badge,
  Button,
  Card,
  Icon,
  InputGroup,
  InputGroupAddon,
  InputGroupTextarea,
  Markdown,
  Tooltip,
} from "../../ui";
import type { EntryPlan } from "../architecture/architecture-plan";
import type { FeatureTreeRead } from "../feature-tree/feature-tree-api";
import { FeatureQuote } from "../feature-tree/FeatureTreeView";
import { pmChatText, pmChatTooLong, type PmChat } from "./pm-chat-api";

import { PmConnectCard } from "./PmConnect";

const OWN_REFUSALS = [
  "pm_input_private", "pm_project_unverified", "pm_input_conflict", "supervisor_unavailable_before_request", "reconcile_required",
  "pm_approval_refused", "pm_approval_unavailable", "pm_input_disposition_refused", "pm_unknown_disposition_refused", "goal_changed", "goal_same", "goal_invalid", "goal_private",
] as const;
const REFUSALS: Readonly<Record<string, OperatorMessageKey>> = {
  ...Object.fromEntries(OWN_REFUSALS.map((code) => [code, `pm.refused.${code}` as OperatorMessageKey])),
  ...Object.fromEntries(["github_unknown", "github_unavailable", "report_failed", "write_failed", "direction_pending"].map((code) => [code, "pm.refused.github" as OperatorMessageKey])),
};

function failureText(failure: OperatorWriteFailure): string {
  if (failure.state === "reload_required") return `${t("write.reload.title")} ${t("write.reload.body")}`;
  return refusalText(failure.state === "refused" ? failure.error.code : "server_unavailable", REFUSALS);
}

const openLink = (url: string) => {
  if (url.startsWith("https://")) void openUrl(url).catch(() => {});
};

function Evidence(props: { readonly title: string; readonly references: readonly string[] }) {
  return (
    <If when={props.references.length > 0}>
      <View class="items-start gap-1 border-l-2 border-success pl-2">
        <Text class="text-xs text-muted-foreground">{props.title}</Text>
        <Each of={props.references} key={(reference) => reference}>
          {(reference) => <Text class="text-xs text-foreground">{reference()}</Text>}
        </Each>
      </View>
    </If>
  );
}

const effectRefs = (effects: PmInputEffects) => effects.kind === "resolved" ? effects.references : [];
const distillationRefs = (distillation: PmInputDistillation) => distillation.kind !== "no_change" ? distillation.references : [];

function ReceiptStatus(props: { readonly receipt: PmInputReceipt }) {
  const receipt = () => props.receipt;
  const settlement = () => receipt().settlement;
  const deferred = () => { const own = settlement(); return own?.state === "deferred" ? own : null; };
  const unknown = () => { const own = settlement(); return own?.state === "unknown" ? own : null; };
  return (
    <View class="gap-1">
      <View class="flex-row flex-wrap items-center gap-2">
        <Badge variant="outline">{t(`pm.thread.state.${receipt().state}`)}</Badge>
        <Text class="text-xs text-muted-foreground">{t("pm.thread.sequence", { seq: receipt().seq })}</Text>
      </View>
      <If when={receipt().stop_requested_at !== null}>
        <Text testID={`pm-stop-requested-${receipt().seq}`} class="text-xs text-warning-text">{t(receipt().state === "running" ? "pm.thread.stopPending" : "pm.thread.stopRecorded")}</Text>
      </If>
      <If when={receipt().blocked_reason}>
        {(reason) => <Text class="text-xs text-warning-text">{t(`pm.thread.block.${reason()}`)}</Text>}
      </If>
      <If when={settlement()}>
        {(result) => (
          <View class="gap-1">
            <Text class="text-xs text-muted-foreground">{t(`pm.thread.cleanup.${result().cleanup}`)}</Text>
            <If when={deferred()}>
              {(own) => <Text class="text-xs text-muted-foreground">{t("pm.thread.retryAt", { time: new Date(own().retry_at).toLocaleString(), reason: own().reason })}</Text>}
            </If>
            <If when={unknown()}>
              {(own) => <Text class="text-xs text-warning-text">{t("pm.thread.unknownReason", { reason: own().reason })}</Text>}
            </If>
          </View>
        )}
      </If>
    </View>
  );
}

/** Read-only diagnostic for the pinned, current identity's earliest unknown outcome. */
function ParkedUnknown(props: { readonly receipt: PmInputReceipt; readonly settlement: Extract<PmInputSettlement, {state:"unknown"}>; readonly chat:PmChat }) {
  const review=signal<{receipt:string;preview:PmUnknownDispositionPreview|null}|null>(null),loading=signal(false),evidence=signal(''),recommendation=signal(''),attested=signal(false);
  const current=()=>{const item=review();return item?.receipt===JSON.stringify(props.receipt)?item.preview:null;};
  const ready=()=>{const item=current();return item?.state==='ready'?item:null;};
  const refs=()=>evidence().split(/\r?\n/u).map(line=>line.trim()).filter(Boolean);
  const formValid=()=>{const preview=ready(),receipt=props.receipt;return preview!==null&&decodePmUnknownDispositionTarget({
    target_request_id:receipt.request_id,expected_seq:receipt.seq,expected_config_revision:receipt.config_revision,expected_attempt_id:receipt.attempt_id,
    expected_sha256:preview.expected_sha256,kind:PM_UNKNOWN_DISPOSITION,effects_reconciled:true,evidence:refs(),recommendation:recommendation().trim()})!==null;};

  let visible=true;cleanup(()=>{visible=false;});
  const read=async()=>{
    const receipt=props.receipt;review.set(null);attested.set(false);evidence.set('');recommendation.set('');loading.set(true);
    const preview=await props.chat.previewUnknown(receipt);if(!visible)return;
    loading.set(false);review.set({receipt:JSON.stringify(receipt),preview});
  };
  const submit=async()=>{
    const preview=ready();if(!preview)return;
    const saved=await props.chat.disposeUnknown(props.receipt,preview,refs(),recommendation().trim(),attested());
    if(visible&&(saved||props.chat.pendingDisposition())){review.set(null);attested.set(false);}
  };
  const investigation = ():OperatorMessageKey => {
    const result=props.settlement;
    if(result.cleanup==="unknown")return "pm.thread.parked.cleanup";
    if(result.reason==="project_effect_unknown")return "pm.thread.parked.effects";
    if(result.reason==="project_scope_changed_after_submission")return "pm.thread.parked.scope";
    if(result.reason==="legacy_recovery_source_unverified")return "pm.thread.parked.legacy";
    if(result.pending || result.reason==="distillation_pending" || result.reason==="distillation_unverified")return "pm.thread.parked.evidence";
    return "pm.thread.parked.unverified";
  };
  const diagnostic = () => {
    const receipt=props.receipt, result=props.settlement;
    return JSON.stringify({repository_id:receipt.repository_id,pm_id:receipt.pm_id,seq:receipt.seq,
      request_id:receipt.request_id,attempt_id:receipt.attempt_id,settled_at:receipt.settled_at,
      stop_requested_at:receipt.stop_requested_at,reason:result.reason,cleanup:result.cleanup},null,2);
  };
  return <View testID="pm-unknown-parked" class="gap-1">
    <Text class="text-xs font-semibold text-warning-text">{t("pm.thread.parked.title")}</Text>
    <Text class="text-xs text-muted-foreground">{t("pm.thread.parked.body")}</Text>
    <Text testID="pm-unknown-investigation" class="text-xs text-foreground">{t(investigation())}</Text>
    <Text class="text-xs text-muted-foreground">{t("pm.thread.parked.refresh")}</Text>
    <If when={!props.chat.pendingDisposition()}>
      <Button testID="pm-disposition-preview" size="sm" variant="outline" disabled={props.chat.busy()||props.chat.unread()||loading()} onPress={()=>void read()}>{t("pm.disposition.review")}</Button>
      <If when={review()?.receipt===JSON.stringify(props.receipt)&&current()?.state!=='ready'}><Text testID="pm-disposition-unavailable" class="text-xs text-warning-text">{t("pm.disposition.unavailable")}</Text></If>
      <If when={ready()}>{item=><Card testID="pm-disposition-form" size="xs" class="gap-2">
        <Text class="text-xs text-foreground">{t(item().cleanup_source==='native_completion'?"pm.disposition.nativeCleanup":"pm.disposition.settlementCleanup")}</Text>
        <Text class="text-xs text-warning-text">{t("pm.disposition.boundary")}</Text>
        <Text class="text-xs text-muted-foreground">{t("pm.disposition.evidence")}</Text>
        <InputGroup disabled={props.chat.busy()}><InputGroupTextarea testID="pm-disposition-evidence" accessibilityLabel={t("pm.disposition.evidence")} value={evidence()} onChange={event=>{evidence.set(event.value);attested.set(false);}} /></InputGroup>
        <Text class="text-xs text-muted-foreground">{t("pm.disposition.recommendation")}</Text>
        <InputGroup disabled={props.chat.busy()}><InputGroupTextarea testID="pm-disposition-recommendation" accessibilityLabel={t("pm.disposition.recommendation")} value={recommendation()} onChange={event=>{recommendation.set(event.value);attested.set(false);}} /></InputGroup>
        <Button testID="pm-disposition-attest" size="sm" variant={attested()?"secondary":"outline"} disabled={props.chat.busy()||!formValid()} onPress={()=>attested.set(!attested())}>{t(attested()?"pm.disposition.attested":"pm.disposition.attest")}</Button>
        <View class="flex-row gap-2"><Button testID="pm-disposition-cancel" size="sm" variant="ghost" disabled={props.chat.busy()} onPress={()=>{review.set(null);attested.set(false);}}>{t("pm.goal.cancel")}</Button>
        <Button testID="pm-disposition-confirm" size="sm" variant="outline" disabled={!attested()||!formValid()||props.chat.busy()||props.chat.unread()} onPress={()=>void submit()}>{t("pm.disposition.confirm")}</Button></View>
      </Card>}</If>
    </If>
    <Text class="text-xs text-muted-foreground">{t("pm.thread.parked.request",{id:props.receipt.request_id})}</Text>
    <Text class="text-xs text-muted-foreground">{t("pm.thread.parked.attempt",{id:props.receipt.attempt_id??""})}</Text>
    <Text class="text-xs text-muted-foreground">{t("pm.thread.parked.recorded",{time:props.receipt.settled_at??""})}</Text>
    <View class="items-start">
      <CopyButton testID="pm-unknown-copy" size="sm" variant="ghost" label={t("pm.thread.parked.copy")} value={diagnostic()} />
    </View>
  </View>;
}

function SettlementEvidence(props: { readonly receipt: PmInputReceipt }) {
  const result = () => props.receipt.settlement;
  const completed = () => { const own = result(); return own?.state === "completed" ? own : null; };
  const pending = () => { const own = result(); return own?.state === "unknown" ? own.pending ?? null : null; };
  const fallback = () => { const own = result(); return own && "brain_fallback" in own ? own.brain_fallback : undefined; };
  return (
    <View class="gap-1">
      <If when={props.receipt.disposition}>{decision=><View testID="pm-disposition-recorded" class="gap-1">
        <Text class="text-xs text-warning-text">{t("pm.disposition.recorded")}</Text>
        <Text class="text-xs text-muted-foreground">{decision().recommendation}</Text>
        <Evidence title={t("pm.disposition.evidence")} references={decision().evidence}/>
        <Text class="text-xs text-muted-foreground">{decision().recorded_at}</Text>
      </View>}</If>
      <If when={fallback()}>{(fallback)=><Text testID="pm-brain-fallback" class="text-xs text-muted-foreground">{t("pm.thread.brainFallback",{from:`${fallback().from.harness}/${fallback().from.model}`,to:`${fallback().to.harness}/${fallback().to.model}`})}</Text>}</If>
      <If when={completed()}>
        {(own) => (
          <View class="gap-2">
            <If when={own().reply !== null}>
              <Markdown markdown={own().reply ?? ""} onLinkPress={openLink} />
            </If>
            <If when={own().reply === null}>
              <Text testID="pm-retired-conversation" class="text-xs text-muted-foreground">{t("pm.thread.historyRetired")}</Text>
            </If>
            <Evidence title={t("pm.thread.effects")} references={effectRefs(own().effects)} />
            <If when={own().distillation.kind==="pending"}><Text testID="pm-distillation-pending" class="text-xs text-warning-text">{t("pm.thread.distillationPending")}</Text></If>
            <Evidence title={t("pm.thread.distillation")} references={distillationRefs(own().distillation)} />
          </View>
        )}
      </If>
      <If when={pending()}>
        {(own) => (
          <View testID="pm-pending-evidence" class="gap-2">
            <Text class="text-xs text-warning-text">{t("pm.thread.pendingEvidence")}</Text>
            <Markdown markdown={own().reply} onLinkPress={openLink} />
            <Evidence title={t("pm.thread.effects")} references={effectRefs(own().effects)} />
            <Evidence title={t("pm.thread.distillation")} references={own().distillation_refs} />
          </View>
        )}
      </If>
    </View>
  );
}

function Turn(props: { readonly entry: PmThreadEntry; readonly onSelect?: (id: string) => void; readonly canSelectQuote:(id:string)=>boolean; readonly chat: PmChat }) {
  return (
    <View testID={`pm-turn-${props.entry.receipt.seq}`} class="gap-2 pb-4">
      <Card variant="muted" size="xs" class={`max-w-xs gap-1.5 ${props.entry.source === "typed" ? "self-end" : "self-start"}`}>
        <If when={props.entry.source === "note" || props.entry.source === "work" || props.entry.source === "mail" || props.entry.source === "goal"}>
          <Text class="text-xs text-muted-foreground">{t(props.entry.source === "note" ? "pm.thread.sourceNote" : props.entry.source === "mail" ? "pm.thread.sourceMail" : props.entry.source === "goal" ? "pm.thread.sourceGoal" : "pm.thread.sourceWork")}</Text>
        </If>
        <Each of={props.entry.quotes} key={(quote) => quote}>
          {(quote) => (
            <If when={props.onSelect !== undefined && props.canSelectQuote(quote())} else={<Text class="text-xs text-muted-foreground">{quote() === GOAL ? t("direction.goal") : quote()}</Text>}>
              <Button size="sm" variant="link" class="h-auto self-start px-0" onPress={() => props.onSelect?.(quote())}>{quote() === GOAL ? t("direction.goal") : quote()}</Button>
            </If>
          )}
        </Each>
        <Text class="text-sm text-foreground">{props.entry.prompt ?? (props.entry.receipt.settlement?.state === "completed" && props.entry.receipt.settlement.reply === null ? t("pm.thread.historyRetired") : t("pm.thread.promptUnavailable"))}</Text>
      </Card>
      <ReceiptStatus receipt={props.entry.receipt} />
      <If when={props.entry.receipt.stop_requested_at === null && (props.entry.receipt.state === "queued" || props.entry.receipt.state === "deferred")}>
        <Button testID={`pm-cancel-${props.entry.receipt.seq}`} size="sm" variant="outline" class="self-start"
          disabled={props.chat.busy() || props.chat.unread()} onPress={() => void props.chat.stop(props.entry.receipt)}>{t("pm.thread.cancelInput")}</Button>
      </If>
      <If when={props.entry.source==='mail'&&props.entry.receipt.disposition!==undefined}><Text testID="pm-disposition-unprocessed-mail" class="text-xs text-warning-text">{t("pm.disposition.mailUnprocessed")}</Text></If>
      <SettlementEvidence receipt={props.entry.receipt} />
    </View>
  );
}

function GoalEditor(props: { readonly chat: PmChat; readonly goal: string; readonly onSaved: () => void }) {
  const chat = props.chat;
  const draft = () => chat.goalDraft()!;
  return (
    <View testID="pm-goal-editor" class="gap-2">
      <If when={draft().from !== props.goal}>
        <Text class="text-xs text-warning-text">{t("pm.goal.now", { text: props.goal })}</Text>
      </If>
      <InputGroup disabled={chat.busy()}>
        <InputGroupTextarea
          testID="pm-goal-input"
          autoCorrect={platform.os !== "windows"}
          value={draft().text}
          autoFocus
          accessibilityLabel={t("direction.goal")}
          accessibilityHint={t("pm.goal.hint")}
          disabled={chat.busy()}
          class="min-h-32 max-h-72"
          onChange={(event) => chat.editGoal({ from: draft().from, text: event.value })}
        />
      </InputGroup>
      <Text class="text-xs text-muted-foreground">{t("pm.goal.hint")}</Text>
      <View class="flex-row justify-end gap-2">
        <Button testID="pm-goal-cancel" size="sm" variant="ghost" disabled={chat.busy()} onPress={() => chat.editGoal(null)}>
          {t("pm.goal.cancel")}
        </Button>
        <Button
          testID="pm-goal-save"
          size="sm"
          loading={chat.busy()}
          disabled={chat.busy() || pmChatText(draft().text) === "" || pmChatText(draft().text) === props.goal}
          onPress={() => void chat.saveGoal(props.goal).then((saved) => { if (saved) props.onSaved(); })}
        >
          {t("pm.goal.save")}
        </Button>
      </View>
    </View>
  );
}

/** Names an entry, or the whole board. */
function pinnedTo(board: DirectionBoard, on: string | null): string {
  if (on === null) return t("pm.note.whole");
  const title = board.entries.find((entry) => entry.id === on)?.title;
  return t("pm.note.on", { name: on === GOAL ? t("direction.goal") : `${on} ${title ?? ""}`.trim() });
}

/** What the owner points at: the whole entry while it is the last pressed one, else one line. */
function Quoted(props: Omit<PmChatPanelProps, "tree" | "onSelect"> & { readonly id: string; readonly board: DirectionBoard; readonly onSelect: (id: string | null) => void }) {
  const chat = props.chat;
  let visible = true;
  cleanup(()=>{visible=false;});
  const entry = (): BoardEntry | null => props.board.entries.find((each) => each.id === props.id) ?? null;
  const below = (id: string): number =>
    props.board.entries.filter((each) => each.parent === id).reduce((sum, each) => sum + 1 + below(each.id), 0);
  const note = (): BoardNote | null => props.board.notes.find((each) => each.id === props.id) ?? null;
  const isGoal = () => props.id === GOAL;
  const name = () => (isGoal() ? t("direction.goal") : `${props.id} ${note() !== null ? t("pm.note") : (entry()?.title ?? "")}`);
  const open = () => props.selected === props.id || chat.quotes().length === 1;
  const source = () => (isGoal() ? props.board.goal.source : entry()?.source);
  const places = () => (props.onPlan === undefined ? null : (entry()?.places ?? null));
  return (
    <Card testID={`pm-quote-${props.id}`} size="xs" class="gap-1.5 border-primary">
      <View class="flex-row items-center gap-2">
        <Button size="sm" variant="ghost" class="min-w-0 flex-1 justify-start px-0" onPress={() => props.onSelect(props.id)}>
          <Text class="min-w-0 shrink text-sm font-medium text-foreground line-clamp-1">{name()}</Text>
        </Button>
        <Button
          testID={`pm-unquote-${props.id}`}
          size="icon-sm"
          variant="ghost"
          accessibilityLabel={t("pm.quote.remove", { id: props.id })}
          onPress={() => {
            chat.unquote(props.id);
            if (props.selected === props.id) props.onSelect(null);
          }}
        >
          <Icon name="x" class="text-muted-foreground" />
        </Button>
      </View>
      <If when={open()}>
        <View testID="direction-entry" class="gap-1.5">
          <If
            when={isGoal() && chat.goalDraft() !== null}
            else={
              <View class="gap-1.5">
                <Markdown
                  markdown={isGoal() ? props.board.goal.sentence.replaceAll("\n", "  \n") : (entry()?.sentence ?? note()?.text ?? "")}
                  onLinkPress={openLink}
                />
                <If when={note()}>
                  {(own) => (
                    <View class="items-start gap-1">
                      <Text class="text-xs text-muted-foreground">{pinnedTo(props.board, own().on)}</Text>
                      <If when={own().when}>
                        {(when) => <Text class="text-xs text-muted-foreground">{t("pm.note.when.line", { when: when() })}</Text>}
                      </If>
                    </View>
                  )}
                </If>
                <If when={!isGoal() && below(props.id) > 0}>
                  <Text class="text-xs text-muted-foreground">{t("pm.quote.below", { count: below(props.id) })}</Text>
                </If>
                <View class="flex-row flex-wrap items-center gap-3">
                  <If when={source()}>
                    {(href) => <ExternalLink testID="direction-source" href={href()} label={t("direction.source")} />}
                  </If>
                  <If when={places()}>
                    {(own) => (
                      <Button
                        testID="direction-show-plan"
                        size="sm"
                        variant="link"
                        class="h-auto px-0"
                        onPress={() => props.onPlan!({ id: props.id, title: entry()!.title, ...own() })}
                      >
                        {t("direction.places.show")}
                      </Button>
                    )}
                  </If>
                  <CopyButton testID="direction-copy-context" variant="ghost" label={t("pm.quote.copy")} value={props.board===null?"":boardContext(props.board, props.id)} />
                  <If when={isGoal()}>
                    <Button
                      testID="pm-goal-edit"
                      size="sm"
                      variant="outline"
                      onPress={() => chat.editGoal({ from: props.board.goal.sentence, text: props.board.goal.sentence })}
                    >
                      {t("pm.goal.edit")}
                    </Button>
                  </If>
                </View>
              </View>
            }
          >
            <GoalEditor
              chat={chat}
              goal={props.board.goal.sentence}
              onSaved={() => {
                if(!visible)return;
                chat.unquote(GOAL);
                props.onSelect(null);
              }}
            />
          </If>
        </View>
      </If>
    </Card>
  );
}

function NativeApproval(props:{readonly receipt:PmApprovalReceipt;readonly chat:PmChat}){
  const receipt=()=>props.receipt;
  return <Card testID={`pm-native-approval-${receipt().relay_id}`} size="xs" class="gap-2 border-warning">
    <Text class="text-xs text-warning-text">{t(`pm.approval.${receipt().state}`)}</Text>
    <Text class="text-xs text-muted-foreground">{receipt().harness} · {receipt().model}</Text>
    <Text class="text-sm font-semibold text-foreground">{receipt().title}</Text>
    <Scroll class="max-h-48"><Text class="text-xs font-mono text-foreground">{receipt().details}</Text></Scroll>
    <If when={receipt().state==="pending"}>
      <View class="flex-row gap-2 justify-end">
        <Each of={receipt().decisions} key={decision=>decision}>
          {decision=><Button testID={`pm-native-decision-${decision()}`} size="sm" variant={decision()==="allow_once"?"outline":"secondary"}
            disabled={props.chat.busy()||props.chat.approvalsUnread()||(props.chat.pendingApproval()[receipt().relay_id]!==undefined&&props.chat.pendingApproval()[receipt().relay_id]!.target.decision!==decision())}
            onPress={()=>void props.chat.decideApproval(receipt(),decision())}>{t(`pm.approval.${decision()}`)}</Button>}
        </Each>
      </View>
    </If>
  </Card>;
}

export interface PmChatPanelProps {
  readonly chat: PmChat;
  /** Null while the text has a fault. The PM can repair it, and there is nothing to point at. */
  readonly board: DirectionBoard | null;
  readonly tree: FeatureTreeRead | null;
  readonly selected: string | null;
  readonly onSelect?: (id: string | null) => void;
  readonly onPlan?: (plan: EntryPlan) => void;
}

/** Shows or hides the conversation, as the button of the navigation rail does on the other side. */
export function PmChatToggle(props: { readonly onPress: () => void }) {
  return (
    <Tooltip content={t("pm.toggle")} placement="bottom">
      <Button testID="pm-toggle" variant="ghost" size="icon-sm" accessibilityLabel={t("pm.toggle")} onPress={props.onPress}>
        <Icon name="panel-right" class="text-muted-foreground" />
      </Button>
    </Tooltip>
  );
}

/**
 * The durable PM main Thread beside the graph. A press on a box points at it here and sends nothing.
 * Receipt evidence triggers a fresh canonical board read; status never implies execution from admission alone.
 */
export function PmChatPanel(props: PmChatPanelProps & { readonly onFold?: () => void }) {
  const chat = props.chat;
  let visible=true;
  cleanup(()=>{visible=false;});
  const canSelectQuote = (id:string) => props.board !== null && (id === GOAL || props.board.entries.some(entry=>entry.id===id) || props.board.notes.some(note=>note.id===id));
  const parked = () => {
    const current=chat.view(),receipt=current?.first_unresolved;
    if(chat.unread()||!current||current.blocked_by_other_identity||!receipt||receipt.repository_id!==current.repository_id
      ||receipt.pm_id!==current.pm_id||receipt.state!=="unknown"||receipt.settlement?.state!=="unknown")return null;
    return receipt.settlement;
  };
  const choosing = signal(false);
  const pickerFailed = signal(false);
  const attach = async () => {
    choosing.set(true);
    pickerFailed.set(false);
    try {
      const result = await OperatorHost.chooseAttachments(t("pm.attach"), t("pm.add"));
      if (result.cancelled || !visible) return;
      if (!result.ok || !result.value) { pickerFailed.set(true); return; }
      chat.setFiles([...chat.files(), ...JSON.parse(result.value)]);
    } catch { if (visible) pickerFailed.set(true); }
    finally { if (visible) choosing.set(false); }
  };
  const tooLong = () => pmChatTooLong(chat.message());
  const canSend = () => !choosing() && !chat.busy() && (chat.pending() !== null || (!chat.unread() && chat.view() !== null && !tooLong() && chat.message() !== ""));
  const send = () => void chat.send().then((sent) => { if (sent && visible) props.onSelect?.(null); });
  const approvalCards=()=>{
    const all=chat.approvals();
    const active=all.filter(item=>item.state==="pending"||item.state==="deciding");
    const recent=all.find(item=>item.state!=="pending"&&item.state!=="deciding");
    return recent?[...active,recent]:active;
  };
  return (
    <View testID="pm-chat" role="region" accessibilityLabel={t("pm.title")} class="min-h-0 flex-1 gap-3">
      <View class="flex-row items-center justify-between">
        <Text role="header" class="text-base font-semibold text-strong">{t("pm.title")}</Text>
        <View class="flex-row items-center gap-2">
          <If when={chat.observedAt()}>
            {time => <Text class="text-xs text-muted-foreground">{t("pm.observedAt", {time: new Date(time()).toLocaleTimeString()})}</Text>}
          </If>
          <Button testID="pm-refresh" size="sm" variant="ghost" onPress={chat.refresh}>{t("pm.refresh")}</Button>
          <If when={props.onFold !== undefined}><PmChatToggle onPress={() => props.onFold?.()} /></If>
        </View>
      </View>
      <If when={chat.unread() ? null : (chat.view()?.mailbox_route ?? null)}>
        {(route) => (
          <View testID="pm-mailbox-route" class="gap-1">
            <Text class={`text-xs ${route().state === "legacy_reconciliation_pending" || route().state === "identity_mismatch" ? "text-warning-text" : "text-muted-foreground"}`}>{t(`pm.mailbox.route.${route().state}`)}</Text>
            <If when={route().legacy_recovery_pending===true}>
              <Text testID="pm-legacy-recovery-pending" class="text-xs text-warning-text">{t("pm.mailbox.legacyRecoveryPending")}</Text>
            </If>
            <If when={route().state === "legacy_reconciliation_pending" || route().state === "identity_mismatch"}>
              <Text class="text-xs text-muted-foreground">{t("pm.mailbox.legacyCounts", { active: route().legacy_active, queued: route().legacy_queued, acknowledged: route().legacy_acknowledged, slots: route().legacy_slots, wakes: route().legacy_wakes, relaunches: route().legacy_relaunches })}</Text>
              <Text class="text-xs text-muted-foreground">{t("pm.mailbox.manualReconciliation")}</Text>
            </If>
          </View>
        )}
      </If>
      <If when={chat.view()?.blocked_by_other_identity}>
        <Text testID="pm-other-identity" class="text-xs text-warning-text">{t("pm.thread.otherIdentity")}</Text>
      </If>
      <If when={chat.pendingDisposition()}>{pending=><Card testID="pm-disposition-pending" size="xs" class="gap-2">
        <Text class="text-xs text-warning-text">{t("pm.disposition.pending")}</Text>
        <Text class="text-xs text-muted-foreground">{pending().target.target_request_id}</Text>
        <Button testID="pm-disposition-check" size="sm" variant="outline" disabled={chat.busy()||chat.unread()} onPress={()=>void chat.checkDisposition()}>{t("pm.disposition.check")}</Button>
      </Card>}</If>
      <If when={chat.view()?.first_unresolved}>
        {(receipt) => (
          <View testID="pm-first-unresolved" class="gap-1 border-b border-border pb-2">
            <Text class="text-xs text-muted-foreground">{t("pm.thread.earliest")}</Text>
            <ReceiptStatus receipt={receipt()} />
            <If when={parked()}>
              {(result) => <ParkedUnknown receipt={receipt()} settlement={result()} chat={chat} />}
            </If>
            <If when={!chat.view()?.entries.some(({ receipt: row }) => row.seq === receipt().seq)}>
              <SettlementEvidence receipt={receipt()} />
            </If>
            <If when={receipt().state === "running" && receipt().stop_requested_at === null}>
              <Button testID="pm-stop" size="sm" variant="outline" class="self-start" disabled={chat.busy() || chat.unread()}
                onPress={() => void chat.stop(receipt())}>{t("pm.thread.requestStop")}</Button>
            </If>
          </View>
        )}
      </If>
      <Each of={approvalCards()} key={item=>item.relay_id}>
        {item=><NativeApproval receipt={item()} chat={chat} />}
      </Each>
      <View class="flex-row justify-between">
        <If when={chat.view()?.next_before_seq != null}>
          <Button testID="pm-older" size="sm" variant="ghost" onPress={chat.older}>{t("pm.thread.older")}</Button>
        </If>
        <If when={chat.before() !== null}>
          <Button testID="pm-latest" size="sm" variant="ghost" onPress={chat.latest}>{t("pm.thread.latest")}</Button>
        </If>
      </View>
      <List
        each={[...(chat.view()?.entries ?? [])]}
        keyExtractor={(entry) => `${entry.receipt.pm_id}:${entry.receipt.seq}`}
        estimatedItemSize={120}
        initialScrollAtEnd
        maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 48 }}
        class="min-h-0 flex-1"
        empty={
          <If when={chat.view() !== null}>
            <Text class="text-sm text-muted-foreground">{t("pm.empty")}</Text>
          </If>
        }
      >
        {(entry) => <Turn entry={entry()} onSelect={props.onSelect} canSelectQuote={canSelectQuote} chat={chat} />}
      </List>
      <If when={chat.unread()}>
        <If when={!chat.needsSetup()}>
          <Text testID="pm-unread" class="text-xs text-warning-text">{t("pm.unread")}</Text>
        </If>
        <If when={chat.repositoryId !== null && chat.view() === null}>
          <PmConnectCard auto={chat.needsSetup()} repositoryId={chat.repositoryId!} onConnected={chat.refresh} />
        </If>
      </If>
      <Each of={chat.quotes()} key={(id) => id}>
        {(id) => (
          <If
            when={id().startsWith(FEATURE_LABEL_PREFIX)}
            else={
              <If when={props.onSelect !== undefined && canSelectQuote(id()) ? props.board : null} else={
                <Card testID={`pm-quote-${id()}`} size="xs" class="gap-1 border-primary">
                  <View class="flex-row items-center gap-2">
                    <Text class="min-w-0 flex-1 text-sm font-medium text-foreground">{id() === GOAL ? t("direction.goal") : id()}</Text>
                    <Button testID={`pm-unquote-${id()}`} size="icon-sm" variant="ghost" accessibilityLabel={t("pm.quote.remove", {id:id()})}
                      disabled={chat.busy() || chat.pending() !== null} onPress={() => chat.unquote(id())}><Icon name="x" /></Button>
                  </View>
                </Card>
              }>
                {(board) => (
                  <Quoted chat={chat} board={board()} selected={props.selected} onSelect={props.onSelect!} onPlan={props.onPlan} id={id()} />
                )}
              </If>
            }
          >
            <FeatureQuote
              id={id().slice(FEATURE_LABEL_PREFIX.length)}
              tree={props.tree}
              open={chat.quotes().at(-1) === id()}
              onRemove={() => chat.unquote(id())}
            />
          </If>
        )}
      </Each>
      <If when={chat.goalFollowUp() !== null}>
        <Text testID="pm-goal-follow-up" class={`text-xs ${chat.goalFollowUp() ? "text-muted-foreground" : "text-warning-text"}`}>
          {t(chat.goalFollowUp() ? "pm.goal.followUpAccepted" : "pm.goal.followUpUnconfirmed")}
        </Text>
      </If>
      <If when={chat.failure()}>
        {(failure) => (
          <Alert testID="pm-failure" variant="destructive" live>
            <AlertTitle>{failureText(failure())}</AlertTitle>
          </Alert>
        )}
      </If>
      <If when={chat.pending() !== null && !chat.busy()}>
        <Text testID="pm-admission-unknown" class="text-xs text-warning-text">{t("pm.thread.admissionUnknown")}</Text>
      </If>
      <If when={pickerFailed()}><Text class="text-xs text-danger-text">{t("pm.attachFailed")}</Text></If>
      <Each of={chat.files()} key={path => path}>
        {(path, index) => (
          <View class="flex-row items-center gap-1 min-w-0">
            <Icon name="file" class="text-muted-foreground" />
            <Text class="flex-1 min-w-0 text-xs text-foreground line-clamp-1">{path().split(/[\\/]/).pop()}</Text>
            <Button testID={`pm-remove-file-${index()}`} size="icon-sm" variant="ghost"
              accessibilityLabel={t("pm.removeFile", { name: path() })}
              disabled={chat.busy() || chat.pending() !== null}
              onPress={() => chat.setFiles(chat.files().filter(file => file !== path()))}><Icon name="x" /></Button>
          </View>
        )}
      </Each>
      <InputGroup invalid={tooLong()} disabled={chat.busy()}>
        <InputGroupTextarea
          testID="pm-input"
          autoCorrect={platform.os !== "windows"}
          value={chat.draft()}
          placeholder={t("pm.field")}
          accessibilityLabel={t("pm.field")}
          disabled={chat.busy() || chat.pending() !== null}
          invalid={tooLong()}
          class="min-h-16 max-h-40"
          onChange={(event) => chat.setDraft(event.value)}
        />
        <InputGroupAddon align="block-end" class="justify-between">
          <Tooltip content={t("pm.attach")}>
            <Button testID="pm-attach" variant="ghost" size="icon-sm" accessibilityLabel={t("pm.attach")}
              disabled={choosing() || chat.busy() || chat.pending() !== null} onPress={() => void attach()}>
              <Icon name="plus" />
            </Button>
          </Tooltip>
          <Button testID="pm-send" size="sm" loading={chat.busy()} disabled={!canSend()} onPress={send}>{t(chat.pending() !== null ? "pm.thread.retryAdmission" : "pm.send")}</Button>
        </InputGroupAddon>
      </InputGroup>
      <If when={tooLong()}>
        <Text class="text-xs text-danger-text">{t("pm.tooLong", { max: PM_CHAT_TEXT_MAX_CHARS })}</Text>
      </If>
    </View>
  );
}
