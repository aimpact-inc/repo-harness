import { OperatorHost } from "repo-harness-native";
import { decodePmAttachments } from "@rh/core/board/pm-attachment";
import type { PmApprovalReceipt } from "@rh/core/board/pm-native-approval";
import { PM_CHAT_TEXT_MAX_CHARS } from "@rh/core/board/mailbox";
import { cleanup, type JSX, signal, List, Scroll, openUrl, platform, Text, View } from "nsh";
import { isLocalPmRepositoryId } from "@rh/core/board/pm-configuration";
import { decodePmUnknownDispositionTarget, PM_UNKNOWN_DISPOSITION, type PmInputReceipt, type PmThreadEntry, type PmInputEffects, type PmInputDistillation, type PmInputSettlement, type PmUnknownDispositionPreview } from "@rh/core/board/pm-input-result";
import { boardContext } from "@rh/core/operator/pm-chat";
import { FEATURE_LABEL_PREFIX, findFeature } from "@rh/core/operator/feature-tree-view";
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
  Item,
  InputGroup,
  InputGroupAddon,
  InputGroupTextarea,
  Markdown,
  QuotedAbove,
  ThreadItem,
  Tooltip,
} from "../../ui";
import type { EntryPlan } from "../architecture/architecture-plan";
import type { FeatureTreeRead } from "../feature-tree/feature-tree-api";
import { PixelArt } from "../board/PixelArt";
import { FeatureQuote } from "../feature-tree/FeatureTreeView";
import { pmChatText, pmChatTooLong, type PmChat } from "./pm-chat-api";
import { pmResults, type PmResult, type WorkFacts } from "./pm-results";

import { PmConnect } from "./PmConnect";

const OWN_REFUSALS = [
  "pm_input_private", "pm_attachment_unavailable", "pm_project_unverified", "pm_input_conflict", "supervisor_unavailable_before_request", "reconcile_required",
  "pm_approval_refused", "pm_approval_unavailable", "pm_input_disposition_refused", "pm_unknown_disposition_refused", "goal_changed", "goal_same", "goal_invalid", "goal_private",
] as const;
const REFUSALS: Readonly<Record<string, OperatorMessageKey>> = {
  ...Object.fromEntries(OWN_REFUSALS.map((code) => [code, `pm.refused.${code}` as OperatorMessageKey])),
  ...Object.fromEntries(["github_unknown", "github_unavailable", "direction_pending"].map((code) => [code, "pm.refused.github" as OperatorMessageKey])),
};

function failureText(failure: OperatorWriteFailure): string {
  if (failure.state === "reload_required") return `${t("write.reload.title")} ${t("write.reload.body")}`;
  return refusalText(failure.state === "refused" ? failure.error.code : "server_unavailable", REFUSALS);
}

const RESULT_ICON = { pull: "git-pull-request", issue: "circle-dot", question: "hand", text: "file-text" } as const;

const openLink = (url: string) => {
  if (/^https:\/\//iu.test(url)) void openUrl(url).catch(() => {});
};

/** An issue or a pull request under its number and title. A press opens it in the browser. */
function ResultItem(props: { readonly result: PmResult; readonly facts: WorkFacts }) {
  const fact = () => (props.result.number === null ? null : props.facts(props.result));
  const icon = () => fact()?.board ? "workflow" : fact()?.merged ? "circle-check" : RESULT_ICON[props.result.kind];
  const number = () => `#${props.result.number}`;
  const expanded = signal(false);
  const name = () => {
    const { kind, key, repository } = props.result;
    if (kind === "question") return t("pm.result.question");
    if (kind === "text") return key;
    const plain = t(`pm.result.${kind}`);
    return fact() === null ? `${repository} · ${plain}` : fact()!.title ?? plain;
  };
  const id = () => props.result.number ?? props.result.kind;
  const spoken = () => props.result.number !== null ? number() : props.result.kind === "question" ? props.result.key.slice("question:".length) : null;
  /** The item itself opens one comment. More than one stay within reach below it. */
  const comments = () => props.result.references.filter((reference) => reference.includes("#"));
  return (
    <View class="items-start gap-1">
      <Item
        testID={`pm-result-${id()}`}
        variant="outline"
        size="sm"
        accessibilityLabel={[spoken(), name(), fact()?.merged ? t("pm.result.merged") : null].filter(Boolean).join(" ")}
        onPress={props.result.href === null ? undefined : () => openLink(props.result.href!)}
        class="min-h-8 gap-2 self-start bg-card px-2.5 py-1"
      >
        <Icon name={icon()} class={`size-4 shrink-0 ${fact()?.merged ? "text-success-text" : "text-muted-foreground"}`} />
        <Text class="min-w-0 shrink text-sm text-foreground line-clamp-1">{name()}</Text>
        <If when={props.result.number !== null && !fact()?.board}>
          <Text class="shrink-0 text-xs text-muted-foreground">{number()}</Text>
        </If>
      </Item>
      <If when={props.result.number !== null && comments().length > 1}>
        <Button testID={`pm-result-comments-${id()}`} size="sm" variant="ghost" expanded={expanded()} onPress={() => expanded.set(!expanded())}>
          <Icon name={expanded() ? "chevron-down" : "chevron-right"} />
          {t("pm.result.comments", { count: comments().length })}
        </Button>
        <If when={expanded()}>
          <Each of={comments()} key={(reference) => reference}>
            {(reference, index) => (
              <Button testID={`pm-result-comment-${id()}-${index()}`} size="sm" variant="link" accessibilityLabel={reference()} onPress={() => openLink(reference())}>
                {t("pm.result.comment", { number: index() + 1 })}
              </Button>
            )}
          </Each>
        </If>
      </If>
    </View>
  );
}

/** What the PM said, and what came of it on a line under it. The PM shows as the carrot boss of the factory, head and collar. */
function Answer(props: { readonly references: readonly string[]; readonly facts: WorkFacts; readonly children?: JSX.Element; readonly testID?: string }) {
  return (
    <ThreadItem
      testID={props.testID}
      icon={<View class="size-8 overflow-hidden rounded-lg bg-rh-accent-tint"><PixelArt name="boss" crop={[0, 0, 32, 32]} /></View>}
      results={pmResults(props.references)}
      resultKey={(result) => result.key}
      result={(result) => <ResultItem result={result()} facts={props.facts} />}
    >
      <View class="gap-1">{props.children}</View>
    </ThreadItem>
  );
}

const readableReason=(reason:string):string=>{
  switch(reason){
    case "pi_image_input_too_large":return t("pm.attachmentReason.pi_image_input_too_large");
    case "oar_image_input_unsupported":return t("pm.attachmentReason.oar_image_input_unsupported");
    case "pm_attachment_unavailable":return t("pm.attachmentReason.pm_attachment_unavailable");
    default:return reason;
  }
};

const effectRefs = (effects: PmInputEffects) => effects.kind === "resolved" ? effects.references : [];
const distillationRefs = (distillation: PmInputDistillation) => distillation.kind !== "no_change" ? distillation.references : [];

/** A finished request says nothing. `detail` is for a request that somebody has to look into: it names the request and its cleanup. */
function ReceiptStatus(props: { readonly receipt: PmInputReceipt; readonly detail?: boolean }) {
  const receipt = () => props.receipt;
  const settlement = () => receipt().settlement;
  const deferred = () => { const own = settlement(); return own?.state === "deferred" ? own : null; };
  const unknown = () => { const own = settlement(); return own?.state === "unknown" ? own : null; };
  return (
    <View class="gap-1">
      <If when={receipt().state !== "completed"}>
        <View class="flex-row flex-wrap items-center gap-2">
          <Badge variant="outline">{t(`pm.thread.state.${receipt().state}`)}</Badge>
          <If when={props.detail}>
            <Text class="text-xs text-muted-foreground">{t("pm.thread.sequence", { seq: receipt().seq })}</Text>
          </If>
        </View>
      </If>
      <If when={receipt().stop_requested_at !== null}>
        <Text testID={`pm-stop-requested-${receipt().seq}`} class="text-xs text-warning-text">{t(receipt().state === "running" ? "pm.thread.stopPending" : "pm.thread.stopRecorded")}</Text>
      </If>
      <If when={receipt().blocked_reason}>
        {(reason) => <Text class="text-xs text-warning-text">{t(`pm.thread.block.${reason()}`)}</Text>}
      </If>
      <If when={settlement()}>
        {(result) => (
          <View class="gap-1">
            <If when={props.detail || result().cleanup === "unknown"}>
              <Text class="text-xs text-muted-foreground">{t(`pm.thread.cleanup.${result().cleanup}`)}</Text>
            </If>
            <If when={deferred()}>
              {(own) => <Text class="text-xs text-muted-foreground">{t("pm.thread.retryAt", { time: new Date(own().retry_at).toLocaleString(), reason: readableReason(own().reason) })}</Text>}
            </If>
            <If when={unknown()}>
              {(own) => <Text class="text-xs text-warning-text">{t("pm.thread.unknownReason", { reason: readableReason(own().reason) })}</Text>}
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

function SettlementEvidence(props: { readonly receipt: PmInputReceipt; readonly facts: WorkFacts }) {
  const result = () => props.receipt.settlement;
  const completed = () => { const own = result(); return own?.state === "completed" ? own : null; };
  const pending = () => { const own = result(); return own?.state === "unknown" ? own.pending ?? null : null; };
  const fallback = () => { const own = result(); return own && "brain_fallback" in own ? own.brain_fallback : undefined; };
  return (
    <View class="gap-2">
      <If when={props.receipt.disposition}>{decision=><Answer testID="pm-disposition-recorded" references={decision().evidence} facts={props.facts}>
        <Text class="text-xs text-warning-text">{t("pm.disposition.recorded")}</Text>
        <Text class="text-xs text-muted-foreground">{decision().recommendation}</Text>
        <Text class="text-xs text-muted-foreground">{decision().recorded_at}</Text>
      </Answer>}</If>
      <If when={fallback()}>{(fallback)=><Text testID="pm-brain-fallback" class="text-xs text-muted-foreground">{t("pm.thread.brainFallback",{from:`${fallback().from.harness}/${fallback().from.model}`,to:`${fallback().to.harness}/${fallback().to.model}`})}</Text>}</If>
      <If when={completed()}>
        {(own) => (
          <Answer references={[...effectRefs(own().effects), ...distillationRefs(own().distillation)]} facts={props.facts}>
            <If when={own().reply !== null} else={<Text testID="pm-retired-conversation" class="text-xs text-muted-foreground">{t("pm.thread.historyRetired")}</Text>}>
              <Markdown markdown={own().reply ?? ""} onLinkPress={openLink} />
            </If>
            <If when={own().distillation.kind==="pending"}><Text testID="pm-distillation-pending" class="text-xs text-warning-text">{t("pm.thread.distillationPending")}</Text></If>
          </Answer>
        )}
      </If>
      <If when={pending()}>
        {(own) => (
          <Answer testID="pm-pending-evidence" references={[...effectRefs(own().effects), ...own().distillation_refs]} facts={props.facts}>
            <Text class="text-xs text-warning-text">{t("pm.thread.pendingEvidence")}</Text>
            <Markdown markdown={own().reply} onLinkPress={openLink} />
          </Answer>
        )}
      </If>
    </View>
  );
}

const SOURCE = { note: "pm.thread.sourceNote", work: "pm.thread.sourceWork", mail: "pm.thread.sourceMail", goal: "pm.thread.sourceGoal" } as const;

interface TurnProps {
  readonly entry: PmThreadEntry;
  readonly onSelect?: (id: string) => void;
  readonly canSelectQuote: (id: string) => boolean;
  readonly quoteName: (id: string) => string;
  readonly facts: WorkFacts;
  readonly chat: PmChat;
}

function Turn(props: TurnProps) {
  const receipt = () => props.entry.receipt;
  const source = () => (props.entry.source === null || props.entry.source === "typed" ? null : SOURCE[props.entry.source]);
  const held = () => props.chat.busy() || props.chat.unread();
  const retired = () => { const own = receipt().settlement; return own?.state === "completed" && own.reply === null; };
  return (
    <View testID={`pm-turn-${receipt().seq}`} class="gap-3 pb-5">
      <View class={`max-w-md ${props.entry.source === "typed" ? "ml-8 self-end" : "mr-8 self-start"}`}>
        <Each of={props.entry.quotes} key={(quote) => quote}>
          {(quote) => (
            <QuotedAbove continues={quote() !== props.entry.quotes[0]}>
              <If when={props.onSelect !== undefined && props.canSelectQuote(quote())} else={<Text class="min-w-0 shrink text-sm text-muted-foreground line-clamp-1">{props.quoteName(quote())}</Text>}>
                <Button size="sm" variant="ghost" class="h-auto min-w-0 shrink px-0" onPress={() => props.onSelect?.(quote())}>
                  <Text class="min-w-0 shrink text-sm text-muted-foreground line-clamp-1">{props.quoteName(quote())}</Text>
                </Button>
              </If>
            </QuotedAbove>
          )}
        </Each>
        <Card variant="muted" size="xs" class="gap-1.5">
          <If when={source()}>{(title) => <Text class="text-xs text-muted-foreground">{t(title())}</Text>}</If>
          <Text class="text-sm text-foreground">{props.entry.prompt ?? t(retired() ? "pm.thread.historyRetired" : "pm.thread.promptUnavailable")}</Text>
        </Card>
      </View>
      <ReceiptStatus receipt={receipt()} />
      <If when={receipt().stop_requested_at === null && (receipt().state === "queued" || receipt().state === "deferred")}>
        <Button testID={`pm-cancel-${receipt().seq}`} size="sm" variant="outline" class="self-start"
          disabled={held()} onPress={() => void props.chat.stop(receipt())}>{t("pm.thread.cancelInput")}</Button>
      </If>
      <If when={receipt().stop_requested_at === null && receipt().state === "running"}>
        <Button testID="pm-stop" size="sm" variant="outline" class="self-start"
          disabled={held()} onPress={() => void props.chat.stop(receipt())}>{t("pm.thread.requestStop")}</Button>
      </If>
      <If when={props.entry.source === "mail" && receipt().disposition !== undefined}><Text testID="pm-disposition-unprocessed-mail" class="text-xs text-warning-text">{t("pm.disposition.mailUnprocessed")}</Text></If>
      <SettlementEvidence receipt={receipt()} facts={props.facts} />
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
function Quoted(props: Omit<PmChatPanelProps, "tree" | "onSelect" | "facts"> & { readonly id: string; readonly board: DirectionBoard; readonly onSelect: (id: string | null) => void }) {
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
  /** Titles that the app already has. An unknown number stands alone. */
  readonly facts: WorkFacts;
  /** The way to get an agent when this computer has none. */
  readonly onEnvironment?: () => void;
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
export function PmChatPanel(props: PmChatPanelProps & { readonly onFold?: () => void; /** What the page puts at the end of the title row. */ readonly actions?: JSX.Element }) {
  const chat = props.chat;
  let visible=true;
  cleanup(()=>{visible=false;});
  const canSelectQuote = (id:string) => props.board !== null && (id === GOAL || props.board.entries.some(entry=>entry.id===id) || props.board.notes.some(note=>note.id===id));
  const quoteName = (id: string): string => {
    if (id === GOAL) return t("direction.goal");
    if (!id.startsWith(FEATURE_LABEL_PREFIX)) return [id, props.board?.entries.find((entry) => entry.id === id)?.title].filter(Boolean).join(" ");
    const feature = id.slice(FEATURE_LABEL_PREFIX.length);
    return (props.tree?.state === "ok" ? findFeature(props.tree.value.needs, feature)?.node.name : null) ?? feature;
  };
  /** The request that holds the queue, unless it is only waiting its turn or at work in the list below. */
  const unresolved = () => {
    const receipt = chat.view()?.first_unresolved ?? null;
    return receipt !== null && (receipt.state === "queued" || receipt.state === "running") && receipt.blocked_reason === null
      && chat.view()!.entries.some(({ receipt: row }) => row.seq === receipt.seq) ? null : receipt;
  };
  const parked = () => {
    const current=chat.view(),receipt=current?.first_unresolved;
    if(chat.unread()||!current||current.blocked_by_other_identity||!receipt||receipt.repository_id!==current.repository_id
      ||receipt.pm_id!==current.pm_id||receipt.state!=="unknown"||receipt.settlement?.state!=="unknown")return null;
    return receipt.settlement;
  };
  const choosing=signal(false),attachFailed=signal(false);
  const chooseAttachments=async()=>{
    if (choosing()||chat.pending()||chat.busy())return;
    choosing.set(true);attachFailed.set(false);
    try{
      const result=await OperatorHost.chooseAttachments(t("pm.attach"),t("pm.addAttachment"));
      if(result.cancelled||!visible)return;
      if(!result.ok||!result.value||!chat.setAttachments([...chat.attachments(),...decodePmAttachments(JSON.parse(result.value))]))attachFailed.set(true);
    }catch{if(visible)attachFailed.set(true);}
    finally{if(visible)choosing.set(false);}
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
          <Button testID="pm-refresh" size="sm" variant="ghost" onPress={chat.refresh}>{t("pm.refresh")}</Button>
          <If when={props.onFold !== undefined}><PmChatToggle onPress={() => props.onFold?.()} /></If>
          {props.actions}
        </View>
      </View>
      <If when={!chat.unread() && isLocalPmRepositoryId(chat.view()?.repository_id ?? "")}>
        <Text testID="pm-local-scope" class="text-xs text-muted-foreground">{t("pm.scope.local")}</Text>
      </If>
      <If when={!chat.unread() && chat.view()?.mailbox_route.state === "identity_mismatch"}>
        <Text testID="pm-mailbox-route" class="text-xs text-warning-text">{t("pm.mailbox.route.identity_mismatch")}</Text>
      </If>
      <If when={chat.view()?.blocked_by_other_identity}>
        <Text testID="pm-other-identity" class="text-xs text-warning-text">{t("pm.thread.otherIdentity")}</Text>
      </If>
      <If when={chat.pendingDisposition()}>{pending=><Card testID="pm-disposition-pending" size="xs" class="gap-2">
        <Text class="text-xs text-warning-text">{t("pm.disposition.pending")}</Text>
        <Text class="text-xs text-muted-foreground">{pending().target.target_request_id}</Text>
        <Button testID="pm-disposition-check" size="sm" variant="outline" disabled={chat.busy()||chat.unread()} onPress={()=>void chat.checkDisposition()}>{t("pm.disposition.check")}</Button>
      </Card>}</If>
      <If when={unresolved()}>
        {(receipt) => (
          <View testID="pm-first-unresolved" class="gap-1 border-b border-border pb-2">
            <Text class="text-xs text-muted-foreground">{t("pm.thread.earliest")}</Text>
            <ReceiptStatus receipt={receipt()} detail />
            <If when={parked()}>
              {(result) => <ParkedUnknown receipt={receipt()} settlement={result()} chat={chat} />}
            </If>
            <If when={!chat.view()?.entries.some(({ receipt: row }) => row.seq === receipt().seq)}>
              <SettlementEvidence receipt={receipt()} facts={props.facts} />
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
      <If when={chat.unread() && chat.view() === null && chat.repositoryId !== null && chat.origin !== null} else={
        <List
          each={[...(chat.view()?.entries ?? [])]}
          keyExtractor={(entry) => `${entry.receipt.pm_id}:${entry.receipt.seq}`}
          estimatedItemSize={120}
          initialScrollAtEnd
          maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 48 }}
          class="min-h-0 flex-1"
          empty={
            <If when={chat.view() !== null}>
              <Text class="text-sm text-muted-foreground">{t(props.board === null ? "pm.empty.page" : "pm.empty")}</Text>
            </If>
          }
        >
          {(entry) => <Turn entry={entry()} onSelect={props.onSelect} canSelectQuote={canSelectQuote} quoteName={quoteName} facts={props.facts} chat={chat} />}
        </List>
      }>
        <PmConnect origin={chat.origin!} repositoryId={chat.repositoryId!} onConnected={chat.refresh} onEnvironment={props.onEnvironment} />
      </If>
      <If when={chat.unread() && (chat.view() !== null || chat.repositoryId === null || chat.origin === null)}>
        <Text testID="pm-unread" class="text-xs text-warning-text">{t("pm.unread")}</Text>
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
        <Text testID="pm-goal-follow-up" class="text-xs text-muted-foreground">
          {t(chat.goalFollowUp() ? "pm.goal.pmFollows" : "pm.goal.saved")}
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
      <If when={attachFailed()}><Text class="text-xs text-danger-text">{t("pm.attachFailed")}</Text></If>
      <Each of={chat.attachments()} key={file=>file.id}>{file=><View class="flex-row items-center gap-1 min-w-0">
        <Icon name="file-text" class="text-muted-foreground" />
        <Text class="flex-1 min-w-0 text-xs text-foreground line-clamp-1">{file().name}</Text>
        <Button testID={`pm-remove-attachment-${file().id}`} size="icon-sm" variant="ghost" accessibilityLabel={t("pm.removeAttachment",{name:file().name})} disabled={chat.busy()||chat.pending()!==null}
          onPress={()=>chat.setAttachments(chat.attachments().filter(value=>value.id!==file().id))}><Icon name="x" /></Button>
      </View>}</Each>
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
          <Tooltip content={t("pm.attach")}><Button testID="pm-attach" variant="ghost" size="icon-sm" accessibilityLabel={t("pm.attach")}
            disabled={choosing()||chat.busy()||chat.pending()!==null} onPress={()=>void chooseAttachments()}><Icon name="plus" /></Button></Tooltip>
          <Button testID="pm-send" size="sm" loading={chat.busy()} disabled={!canSend()} onPress={send}>{t(chat.pending() !== null ? "pm.thread.retryAdmission" : "pm.send")}</Button>
        </InputGroupAddon>
      </InputGroup>
      <If when={tooLong()}>
        <Text class="text-xs text-danger-text">{t("pm.tooLong", { max: PM_CHAT_TEXT_MAX_CHARS })}</Text>
      </If>
    </View>
  );
}
