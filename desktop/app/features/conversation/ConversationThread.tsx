import { Image, type JSX, List, Scroll, signal, Text, View } from "nsh";
import { LiveAnswer, StatusPill, StepTimeline, type RunState } from "dev-ui";
import type {
  ConversationActivityV1,
  ConversationAdvisoryItemV1,
  ConversationAdvisoryMetricsV1,
  ConversationMessageV1,
  ConversationPartV1,
  ConversationPlanV1,
  ConversationReportV1,
  ConversationSpokenMessageV1,
  ConversationThreadV1,
  ConversationToolSummary,
} from "@rh/core/operator/conversation";
import { localTimeWords } from "../../api/reads";
import { CopyButton } from "../../components/CommandLine";
import { t } from "../../i18n";
import {
  Badge, type BadgeVariant, Button, Card, Collapsible, Empty, EmptyDescription, EmptyHeader, Icon, type IconName, Item, motion,
} from "../../ui";

export const TOOL_ICON: Readonly<Record<ConversationToolSummary, IconName>> = {
  read: "book-open",
  search: "search",
  edit: "pencil",
  run: "terminal",
  web: "globe",
  agent: "bot",
  plan: "list-checks",
  message: "mail",
  other: "wrench",
};

const RECENT_ACTIVITY = 3;
/** A longer diff starts closed, so one change does not push the messages away. */
const OPEN_DIFF_LINES = 12;
/** An image keeps its own size up to this box, in points. */
const IMAGE_MAX_WIDTH = 320;
const IMAGE_MAX_HEIGHT = 192;

type StepPart = Extract<ConversationPartV1, { readonly kind: "thinking" | "tool_call" | "image_placeholder" | "omitted" }>;
type BlockPart = Exclude<ConversationPartV1, StepPart>;
/** Steps that follow each other share one row; text, images and changes stand alone. */
type MessageRun = { readonly kind: "steps"; readonly steps: readonly StepPart[] } | BlockPart;

const isStep = (part: ConversationPartV1 | undefined): part is StepPart =>
  part !== undefined && part.kind !== "text" && part.kind !== "image" && part.kind !== "code_change";

/** A host can log every tool use as its own reply, so steps that meet at a message boundary join into one row. */
function joinSteps(messages: readonly ConversationMessageV1[]): readonly ConversationMessageV1[] {
  const rows: ConversationMessageV1[] = [];
  for (const message of messages) {
    const last = rows.at(-1);
    if (
      last?.role === "assistant" && message.role === "assistant" &&
      isStep(last.parts.at(-1)) && isStep(message.parts[0])
    ) {
      rows[rows.length - 1] = { ...last, parts: [...last.parts, ...message.parts] };
    } else {
      rows.push(message);
    }
  }
  return rows;
}

function messageRuns(parts: readonly ConversationPartV1[]): readonly MessageRun[] {
  const runs: MessageRun[] = [];
  for (const part of parts) {
    if (!isStep(part)) {
      runs.push(part);
      continue;
    }
    const last = runs.at(-1);
    if (last?.kind === "steps") runs[runs.length - 1] = { kind: "steps", steps: [...last.steps, part] };
    else runs.push({ kind: "steps", steps: [part] });
  }
  return runs;
}

/** `#4352 Title`, or the number alone while no board gives the title. */
export const threadName = (issue: number | null, titles: ReadonlyMap<number, string>): string =>
  issue === null ? t("conversation.worker.noIssue") : [`#${issue}`, titles.get(issue)].filter(Boolean).join(" ");

/** What a tool use did, without the host's own tool name. */
export const activityText = (entry: ConversationActivityV1): string =>
  [t(`conversation.tool.${entry.summary}`), entry.file].filter(Boolean).join(" ");

/** `idle` is the neutral pill: the log records that a step happened, not how it ended. */
function stepPill(step: StepPart): { readonly icon: IconName; readonly label: string; readonly meta?: string } {
  if (step.kind === "thinking") return { icon: "brain-circuit", label: t("conversation.thinking") };
  if (step.kind === "tool_call") {
    return { icon: TOOL_ICON[step.summary], label: t(`conversation.tool.${step.summary}`), meta: step.name };
  }
  if (step.kind === "image_placeholder") return { icon: "image", label: t(`conversation.image.${step.reason}`) };
  return { icon: "eye-off", label: t(`conversation.hidden.${step.reason}`) };
}

function Truncated(props: { readonly when: boolean }) {
  return (
    <If when={props.when}>
      <Text class="text-xs text-muted-foreground">{t("conversation.truncated")}</Text>
    </If>
  );
}

/** One quiet line that opens its details. `label` is what a screen reader reads for the whole line. */
function Disclosure(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly label: string;
  readonly testID?: string;
  readonly summary: JSX.Element;
  readonly children: JSX.Element;
}) {
  return (
    <Collapsible
      open={props.open}
      trigger={
        <Item
          testID={props.testID}
          size="sm"
          expanded={props.open}
          accessibilityLabel={props.label}
          onPress={() => props.onOpenChange(!props.open)}
          class="min-h-7 gap-1.5 px-1 py-0.5"
        >
          <Icon
            name={props.open ? "chevron-down" : "chevron-right"}
            class="size-3.5 shrink-0 text-muted-foreground"
          />
          {props.summary}
        </Item>
      }
    >
      {props.children}
    </Collapsible>
  );
}

interface StepGroup {
  readonly icon: IconName;
  readonly label: string;
  readonly count: number;
}

/** The same kind of step counts up in place, in the order of its first use. */
function stepGroups(steps: readonly StepPart[]): readonly StepGroup[] {
  const groups = new Map<string, StepGroup>();
  for (const { icon, label } of steps.map(stepPill)) {
    groups.set(label, { icon, label, count: (groups.get(label)?.count ?? 0) + 1 });
  }
  return [...groups.values()];
}

const groupText = (group: StepGroup): string =>
  group.count === 1 ? group.label : t("conversation.steps.count", { label: group.label, count: group.count });

function StepGroups(props: { readonly groups: readonly StepGroup[] }) {
  return (
    <View class="min-w-0 flex-1 flex-row flex-wrap items-center gap-x-3 gap-y-1">
      <Each of={props.groups} key={(group) => group.label}>
        {(group) => (
          <View class="min-w-0 shrink flex-row items-center gap-1">
            <Icon name={group().icon} class="size-3.5 shrink-0 text-muted-foreground" />
            <Text class="min-w-0 shrink text-xs text-muted-foreground">{groupText(group())}</Text>
          </View>
        )}
      </Each>
    </View>
  );
}

/** Tool names are details of the host, so they wait behind the line that counts the steps. */
function Steps(props: {
  readonly steps: readonly StepPart[];
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const groups = () => stepGroups(props.steps);
  return (
    <If
      when={props.steps.some((step) => step.kind === "tool_call")}
      else={
        <View class="min-h-7 flex-row items-center px-1">
          <StepGroups groups={groups()} />
        </View>
      }
    >
      <Disclosure
        open={props.open}
        onOpenChange={props.onOpenChange}
        label={groups().map(groupText).join(", ")}
        summary={<StepGroups groups={groups()} />}
      >
        <Scroll class="max-h-40" contentClass="flex-row flex-wrap items-center gap-1.5 py-1 pl-6">
          <Each of={props.steps} key={(_step, index) => index}>
            {(step) => (
              <StatusPill
                state="idle"
                icon={stepPill(step()).icon}
                label={stepPill(step()).label}
                meta={stepPill(step()).meta}
              />
            )}
          </Each>
        </Scroll>
      </Disclosure>
    </If>
  );
}

const DIFF_LINE: Readonly<Record<string, { readonly row: string; readonly sign: string }>> = {
  "+": { row: "bg-success/10", sign: "text-success-text" },
  "-": { row: "bg-destructive/10", sign: "text-danger-text" },
};

/** Long lines wrap beside their sign, so a narrow pane cuts no code. */
function Diff(props: { readonly diff: string }) {
  return (
    <Scroll class="max-h-64 rounded-sm bg-recessed" contentClass="py-1">
      <Each of={props.diff.split("\n")} key={(_line, index) => index}>
        {(line) => {
          const marked = () => /^[+\- ]/u.test(line());
          return (
            <View class={`flex-row gap-1.5 px-2 ${DIFF_LINE[line().charAt(0)]?.row ?? ""}`}>
              <Text class={`w-2 shrink-0 font-mono text-xs ${DIFF_LINE[line().charAt(0)]?.sign ?? ""}`}>
                {marked() ? line().charAt(0) : " "}
              </Text>
              <Text
                class={`min-w-0 flex-1 select-text font-mono text-xs ${marked() ? "text-foreground" : "text-muted-foreground"}`}
              >
                {marked() ? line().slice(1) : line()}
              </Text>
            </View>
          );
        }}
      </Each>
    </Scroll>
  );
}

function CodeChange(props: {
  readonly change: Extract<ConversationPartV1, { readonly kind: "code_change" }>;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const name = () => props.change.file ?? t("conversation.change.file");
  const added = () => `+${props.change.additions ?? 0}`;
  const removed = () => `−${props.change.deletions ?? 0}`;
  return (
    <Card size="xs" class="gap-1 p-1.5">
      <If
        when={props.change.diff !== null}
        else={
          <View class="flex-row flex-wrap items-center gap-x-2 gap-y-1 px-1 py-0.5">
            <Text class="min-w-0 shrink font-mono text-xs text-foreground">{name()}</Text>
            <Text class="text-xs text-muted-foreground">{t("conversation.change.unrecorded")}</Text>
          </View>
        }
      >
        <Disclosure
          open={props.open}
          onOpenChange={props.onOpenChange}
          label={`${t("conversation.change.diff")}: ${name()}, ${added()} ${removed()}`}
          summary={
            <View class="min-w-0 flex-1 flex-row items-center gap-2">
              <Text class="min-w-0 flex-1 font-mono text-xs text-foreground line-clamp-1">{name()}</Text>
              <Text class="shrink-0 font-mono text-xs text-success-text">{added()}</Text>
              <Text class="shrink-0 font-mono text-xs text-danger-text">{removed()}</Text>
            </View>
          }
        >
          <View class="gap-1 pt-1">
            <Diff diff={props.change.diff ?? ""} />
            <Truncated when={props.change.truncated} />
          </View>
        </Disclosure>
      </If>
    </Card>
  );
}

/** The wire contract puts IHDR first, so the size is at bytes 16 to 23: a small image is not blown up. */
function imageBox(png: string): { readonly width: number; readonly aspectRatio: number } {
  const head = atob(png.slice(0, 32));
  const uint32 = (at: number) => [0, 1, 2, 3].reduce((sum, index) => sum * 256 + head.charCodeAt(at + index), 0);
  const width = uint32(16);
  const aspectRatio = width / uint32(20);
  return { width: Math.min(width, IMAGE_MAX_WIDTH, IMAGE_MAX_HEIGHT * aspectRatio), aspectRatio };
}

/** One run. The row key holds the kind, so a run view keeps the kind that it was made for. */
function RunView(props: {
  readonly run: MessageRun;
  readonly role: ConversationSpokenMessageV1["role"];
  /** What the user chose. Undefined: the run still has its first state. */
  readonly open: boolean | undefined;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const as = <K extends MessageRun["kind"]>(_kind: K) => props.run as Extract<MessageRun, { readonly kind: K }>;
  switch (props.run.kind) {
    case "steps":
      return (
        <Steps
          steps={as("steps").steps}
          // Content that the service withheld is a gap in the thread, so its row starts open.
          open={props.open ?? as("steps").steps.some((step) => step.kind === "omitted" || step.kind === "image_placeholder")}
          onOpenChange={props.onOpenChange}
        />
      );
    case "text":
      return (
        <View class="gap-1">
          <If
            when={props.role === "assistant"}
            else={
              <Text class={`text-foreground ${props.role === "terminal" ? "font-mono text-xs" : "text-sm"}`}>
                {as("text").text}
              </Text>
            }
          >
            <LiveAnswer markdown={as("text").text} streaming={false} />
          </If>
          <Truncated when={as("text").truncated} />
        </View>
      );
    case "image":
      return (
        <Image
          src={`data:${as("image").media_type};base64,${as("image").data}`}
          accessibilityLabel={t("conversation.image")}
          class="max-w-full rounded-sm object-contain"
          style={imageBox(as("image").data)}
        />
      );
    case "code_change":
      return (
        <CodeChange
          change={as("code_change")}
          open={props.open ?? (as("code_change").diff ?? "").split("\n").length <= OPEN_DIFF_LINES}
          onOpenChange={props.onOpenChange}
        />
      );
  }
}

const messageWords = (message: ConversationSpokenMessageV1): string =>
  message.parts.flatMap((part) => (part.kind === "text" ? [part.text] : [])).join("\n\n");

/** Shows over the message while the pointer or the keyboard focus is in it. */
function MessageActions(props: { readonly id: string; readonly text: string; readonly onQuote: (text: string) => void }) {
  return (
    <View class={`absolute right-0 top-0 flex-row rounded-md border border-border bg-popover opacity-0 group-hover:opacity-100 focus-within:opacity-100 ${motion.popup}`}>
      <Button testID={`conversation-quote-${props.id}`} size="sm" variant="ghost" onPress={() => props.onQuote(props.text)}>
        <Icon name="reply" />
        {t("conversation.quote.reply")}
      </Button>
      <CopyButton testID={`conversation-copy-${props.id}`} size="sm" variant="ghost" value={props.text} />
    </View>
  );
}

function Message(props: {
  readonly message: ConversationSpokenMessageV1;
  readonly opened: Readonly<Record<string, boolean>>;
  readonly onOpenChange: (key: string, open: boolean) => void;
  readonly onQuote: (text: string) => void;
}) {
  return (
    <View class={`group ${props.message.role === "user" ? "flex-row justify-end pl-10" : ""}`}>
      <View
        role="group"
        accessibilityLabel={t(`conversation.role.${props.message.role}`)}
        class={`gap-2 ${
          props.message.role === "user"
            ? "min-w-0 shrink rounded-lg bg-secondary px-3 py-2"
            : props.message.role === "terminal"
              ? "rounded-md bg-recessed p-3"
              : ""
        }`}
      >
        <Each
          of={messageRuns(props.message.parts).map((run, index) => ({
            run,
            key: `${props.message.id}:${index}:${run.kind}`,
          }))}
          key={(entry) => entry.key}
        >
          {(entry) => (
            <RunView
              run={entry().run}
              role={props.message.role}
              open={props.opened[entry().key]}
              onOpenChange={(open) => props.onOpenChange(entry().key, open)}
            />
          )}
        </Each>
      </View>
      <If when={messageWords(props.message)}>
        {(words) => <MessageActions id={props.message.id} text={words()} onQuote={props.onQuote} />}
      </If>
    </View>
  );
}

/** A worker reported. The row quotes the thread of the report, and opens it while the thread is in the read. */
function ReportRow(props: { readonly report: ConversationReportV1; readonly name: string; readonly onOpen: (() => void) | undefined }) {
  return (
    <View class="border-l-2 border-border pl-1">
      <Item
        testID={`conversation-${props.report.id}`}
        size="sm"
        accessibilityLabel={`${t("conversation.role.report")}: ${props.name}`}
        onPress={props.onOpen}
        class="min-h-8 gap-2 px-2 py-1"
      >
        <Icon name="mail" class="size-4 shrink-0 text-muted-foreground" />
        <Text class="shrink-0 text-xs text-muted-foreground">{t("conversation.role.report")}</Text>
        <Text class={`min-w-0 flex-1 text-sm line-clamp-1 ${props.onOpen ? "font-medium text-foreground" : "text-muted-foreground"}`}>
          {props.name}
        </Text>
        <If when={props.onOpen}>
          <Icon name="arrow-right" class="size-4 shrink-0 text-muted-foreground" />
        </If>
      </Item>
    </View>
  );
}

interface TranscriptProps {
  readonly thread: ConversationThreadV1;
  /** The worker threads of this read. A report of any other thread has nothing to open. */
  readonly workers: readonly ConversationThreadV1[];
  readonly titles: ReadonlyMap<number, string>;
  readonly onOpenThread: (threadId: string) => void;
  /** Starts a message to the orchestrator that quotes this text. */
  readonly onQuote: (text: string) => void;
}

const reportOf = (entry: ConversationMessageV1) => (entry.role === "report" ? entry : null);
const spokenOf = (entry: ConversationMessageV1) => (entry.role === "report" ? null : entry);

function Transcript(props: TranscriptProps) {
  // The list reuses its rows, so what is open is kept here by message and run.
  const opened = signal<Readonly<Record<string, boolean>>>({});
  const openerOf = ({ thread_id }: ConversationReportV1) =>
    props.workers.some((worker) => worker.thread_id === thread_id) ? () => props.onOpenThread(thread_id) : undefined;
  return (
    <List
      each={joinSteps(props.thread.messages)}
      keyExtractor={(message) => message.id}
      estimatedItemSize={96}
      initialScrollAtEnd
      maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 48 }}
      class="min-h-0 flex-1"
      header={
        <If when={props.thread.omitted_messages > 0}>
          <Text class="pb-3 text-center text-xs text-muted-foreground">
            {t("conversation.omitted", { count: props.thread.omitted_messages })}
          </Text>
        </If>
      }
      empty={
        // The unread part of the log can hold messages, so only a complete read proves an empty thread.
        <If when={!props.thread.source_truncated}>
          <Text class="py-6 text-center text-sm text-muted-foreground">{t("conversation.empty")}</Text>
        </If>
      }
    >
      {(entry) => (
        <View class="pb-4">
          <If when={reportOf(entry())}>
            {(report) => (
              <ReportRow report={report()} name={threadName(report().issue, props.titles)} onOpen={openerOf(report())} />
            )}
          </If>
          <If when={spokenOf(entry())}>
            {(message) => (
              <Message
                message={message()}
                opened={opened()}
                onOpenChange={(key, open) => opened.update((all) => ({ ...all, [key]: open }))}
                onQuote={props.onQuote}
              />
            )}
          </If>
        </View>
      )}
    </List>
  );
}

const PLAN_STATE: Readonly<Record<ConversationPlanV1["steps"][number]["status"], RunState>> = {
  pending: "queued",
  in_progress: "working",
  completed: "completed",
};

function PlanSummary(props: { readonly plan: ConversationPlanV1 }) {
  const open = signal(false);
  const title = () => {
    const total = props.plan.steps.length + props.plan.omitted_steps;
    // The status of a left-out step is not known, so no done count is true then.
    return props.plan.omitted_steps > 0
      ? t("conversation.plan.short", { total })
      : t("conversation.plan", {
          done: props.plan.steps.filter((step) => step.status === "completed").length,
          total,
        });
  };
  const current = () => props.plan.steps.find((step) => step.status === "in_progress")?.text;
  return (
    <Disclosure
      testID="conversation-plan"
      open={open()}
      onOpenChange={(next) => open.set(next)}
      label={[title(), current()].filter(Boolean).join(", ")}
      summary={
        <View class="min-w-0 flex-1 flex-row items-center gap-2">
          <Text class="shrink-0 text-xs font-medium text-foreground">{title()}</Text>
          <If when={!open() && current()}>
            {(step) => <Text class="min-w-0 flex-1 text-xs text-muted-foreground line-clamp-1">{step()}</Text>}
          </If>
        </View>
      }
    >
      <Scroll class="max-h-40" contentClass="pt-1 pl-1">
        <StepTimeline
          label={title()}
          steps={props.plan.steps.map((step, index) => ({
            id: String(index),
            title: step.text,
            status: { state: PLAN_STATE[step.status], label: t(`conversation.plan.${step.status}`) },
          }))}
        />
        <If when={props.plan.omitted_steps > 0}>
          <Text class="text-xs text-muted-foreground">
            {t("conversation.plan.omitted", { count: props.plan.omitted_steps })}
          </Text>
        </If>
      </Scroll>
    </Disclosure>
  );
}

function RecentActivity(props: { readonly activity: readonly ConversationActivityV1[] }) {
  const open = signal(false);
  const newest = () => [...props.activity].reverse();
  const summary = () => [...new Set(newest().map(activityText))].slice(0, RECENT_ACTIVITY).join(" · ");
  return (
    <Disclosure
      testID="conversation-recent"
      open={open()}
      onOpenChange={(next) => open.set(next)}
      label={`${t("conversation.recent")}: ${summary()}`}
      summary={
        <View class="min-w-0 flex-1 flex-row items-center gap-2">
          <Text class="shrink-0 text-xs font-medium text-foreground">{t("conversation.recent")}</Text>
          <Text class="min-w-0 flex-1 text-xs text-muted-foreground line-clamp-1">{summary()}</Text>
        </View>
      }
    >
      <View class="flex-row flex-wrap items-center gap-1.5 py-1 pl-6">
        <Each of={newest()} key={(_entry, index) => index}>
          {(entry) => (
            <StatusPill
              state="idle"
              icon={TOOL_ICON[entry().summary]}
              label={t(`conversation.tool.${entry().summary}`)}
              meta={entry().tool}
              file={entry().file ?? undefined}
            />
          )}
        </Each>
      </View>
    </Disclosure>
  );
}

/** What the seat did last and its plan, one line each. A thread that recorded neither shows neither. */
function ThreadSummary(props: { readonly thread: ConversationThreadV1 }) {
  return (
    <If when={props.thread.activity.length > 0 || props.thread.plan !== null}>
      <View class="border-b border-border pb-2">
        <If when={props.thread.activity.length > 0}>
          <RecentActivity activity={props.thread.activity} />
        </If>
        <If when={props.thread.plan}>{(plan) => <PlanSummary plan={plan()} />}</If>
      </View>
    </If>
  );
}

type AdvisoryStatusKey =
  | "pending"
  | "emitted"
  | "acknowledged"
  | "accepted"
  | "dismissed"
  | "superseded"
  | "expired"
  | "superseded_before_delivery"
  | "expired_before_delivery";

function advisoryStatus(item: ConversationAdvisoryItemV1): { readonly key: AdvisoryStatusKey; readonly variant: BadgeVariant } {
  if (item.applicability === "superseded" && item.delivery === "pending") {
    return { key: "superseded_before_delivery", variant: "warning" };
  }
  if (item.applicability === "expired" && item.delivery === "pending") {
    return { key: "expired_before_delivery", variant: "secondary" };
  }
  if (item.applicability === "superseded") return { key: "superseded", variant: "secondary" };
  if (item.applicability === "expired") return { key: "expired", variant: "secondary" };
  if (item.disposition === "accepted") return { key: "accepted", variant: "success" };
  if (item.disposition === "dismissed") return { key: "dismissed", variant: "secondary" };
  if (item.delivery === "acknowledged") return { key: "acknowledged", variant: "success" };
  if (item.delivery === "emitted") return { key: "emitted", variant: "info" };
  return { key: "pending", variant: "outline" };
}

function AdvisoryMetrics(props: { readonly metrics: ConversationAdvisoryMetricsV1 }) {
  return (
    <View testID="conversation-advisory-metrics" role="group" class="min-w-0 flex-row flex-wrap items-center gap-x-2.5 gap-y-0.5">
      <Text class="font-mono text-xs text-muted-foreground">
        {t("conversation.advisories.total", { count: props.metrics.total })}
      </Text>
      <Text class="font-mono text-xs text-muted-foreground">
        {t("conversation.advisories.emitted", { count: props.metrics.emitted })}
      </Text>
      <Text class="font-mono text-xs text-muted-foreground">
        {t("conversation.advisories.acknowledged", { count: props.metrics.acknowledged })}
      </Text>
      <Text class="font-mono text-xs text-muted-foreground">
        {t("conversation.advisories.accepted", { count: props.metrics.accepted })}
      </Text>
      <Text
        class={`font-mono text-xs ${props.metrics.superseded_before_delivery > 0 ? "text-warning-text" : "text-muted-foreground"}`}
      >
        {t("conversation.advisories.supersededBeforeDelivery", { count: props.metrics.superseded_before_delivery })}
      </Text>
      <Text
        class={`font-mono text-xs ${props.metrics.expired_before_delivery > 0 ? "text-warning-text" : "text-muted-foreground"}`}
      >
        {t("conversation.advisories.expiredBeforeDelivery", { count: props.metrics.expired_before_delivery })}
      </Text>
    </View>
  );
}

function AdvisoryRow(props: { readonly item: ConversationAdvisoryItemV1 }) {
  const status = () => advisoryStatus(props.item);
  const stateLine = () => [
    props.item.observer_model,
    t(`conversation.advisories.applicability.${props.item.applicability}`),
    t(`conversation.advisories.delivery.${props.item.delivery}`),
    t(`conversation.advisories.disposition.${props.item.disposition}`),
  ].join(" · ");
  return (
    <View testID={`conversation-advisory-${props.item.advisory_id}`} class="gap-1 border-t border-hairline py-2">
      <View class="flex-row flex-wrap items-center gap-x-2 gap-y-1">
        <Badge variant={props.item.kind === "counterexample" ? "warning" : "info"}>
          <Icon name={props.item.kind === "counterexample" ? "triangle-alert" : "info"} class="size-3" />
          {t(`conversation.advisories.kind.${props.item.kind}`)}
        </Badge>
        <Badge variant={status().variant}>{t(`conversation.advisories.status.${status().key}`)}</Badge>
        <Text class="min-w-0 shrink font-mono text-xs text-foreground line-clamp-1">
          {`${props.item.path} @ ${props.item.content_digest_short}`}
        </Text>
        <Text class="shrink-0 font-mono text-xs text-muted-foreground">
          {localTimeWords(props.item.created_at, Date.now())}
        </Text>
      </View>
      <Text class="font-mono text-xs text-muted-foreground line-clamp-1">{stateLine()}</Text>
      <View class="gap-0.5">
        <Text class="select-text text-xs text-foreground">
          <Text class="font-medium text-muted-foreground">{`${t("conversation.advisories.invariant")}: `}</Text>
          {props.item.invariant}
        </Text>
        <Text class="select-text text-xs text-foreground">
          <Text class="font-medium text-muted-foreground">{`${t("conversation.advisories.trigger")}: `}</Text>
          {props.item.trigger}
        </Text>
        <Text class="select-text text-xs text-foreground">
          <Text class="font-medium text-muted-foreground">{`${t("conversation.advisories.observed")}: `}</Text>
          {props.item.observed}
        </Text>
      </View>
    </View>
  );
}

/** Read-only timeline of Supervisor-recorded shadow advisories for one worker thread. Zero actions or write controls. */
function AdvisoryTimeline(props: { readonly thread: ConversationThreadV1 }) {
  const show = () => props.thread.advisories.length > 0 || (props.thread.advisory_metrics?.total ?? 0) > 0;
  return (
    <If when={show()}>
      <View
        testID="conversation-advisories"
        role="region"
        accessibilityLabel={t("conversation.advisories")}
        class="gap-1.5 border-b border-border pb-2"
      >
        <Text role="header" class="text-xs font-medium text-foreground">{t("conversation.advisories")}</Text>
        <If when={props.thread.advisory_metrics}>{(metrics) => <AdvisoryMetrics metrics={metrics()} />}</If>
        <If when={props.thread.advisories.length > 0}>
          <Scroll class="max-h-56" contentClass="gap-0">
            <Each of={props.thread.advisories} key={(item) => item.advisory_id}>
              {(item) => <AdvisoryRow item={item()} />}
            </Each>
          </Scroll>
        </If>
      </View>
    </If>
  );
}

function ThreadBody(props: TranscriptProps) {
  const unavailable = () =>
    props.thread.availability.state === "unavailable" ? props.thread.availability.reason : null;
  const fromPane = () =>
    props.thread.availability.state === "available" && props.thread.availability.source === "pane";
  return (
    <View class="min-h-0 flex-1 gap-3">
      <AdvisoryTimeline thread={props.thread} />
      <If
        when={unavailable()}
        else={
          <View class="min-h-0 flex-1 gap-3">
            <ThreadSummary thread={props.thread} />
            <If when={fromPane()}>
              <Text class="text-xs text-muted-foreground">{t("conversation.source.pane")}</Text>
            </If>
            <If when={props.thread.source_truncated}>
              <Text class="text-xs text-muted-foreground">{t("conversation.source.truncated")}</Text>
            </If>
            <Transcript {...props} />
          </View>
        }
      >
        {(reason) => (
          <Empty class="flex-1">
            <EmptyHeader>
              <EmptyDescription>{t(`conversation.unavailable.${reason()}`)}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
      </If>
    </View>
  );
}

/** Message ids count from the start of one session, so a new binding must not reuse a row or a scroll position. */
export function ConversationThread(props: TranscriptProps & { readonly testID: string }) {
  return (
    <View testID={props.testID} class="min-h-0 flex-1">
      <Each of={[props.thread]} key={(thread) => `${thread.thread_id}:${thread.binding}`}>
        {(thread) => <ThreadBody {...props} thread={thread()} />}
      </Each>
    </View>
  );
}
