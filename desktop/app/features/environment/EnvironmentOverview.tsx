import { Scroll, signal, Text, View } from "nsh";
import { CommandLine } from "../../components/CommandLine";
import { StatusMark, type StatusTone } from "../../components/StatusMark";
import { WorkerTile } from "../../components/WorkerTile";
import { t } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  CardTitle,
  Icon,
  InputGroup,
  InputGroupAddon,
  InputGroupTextarea,
  Separator,
  type BadgeVariant,
} from "../../ui";
import {
  handedFixes,
  openFixes,
  type EnvironmentChatTurn,
  type EnvironmentFact,
  type EnvironmentFix,
  type EnvironmentRuntime,
  type EnvironmentTone,
  type EnvironmentView,
} from "./environment-view";

export interface EnvironmentOverviewActions {
  readonly onRecheck?: () => void;
  readonly onRuntimeAction?: (runtimeId: string, action: string) => void;
  /** The owner pressed Send. The static view only reports the text. */
  readonly onSend?: (text: string) => void;
}

const MARK: Readonly<Record<EnvironmentTone, StatusTone>> = {
  ok: "success",
  attention: "warning",
  pending: "info",
  neutral: "muted",
};

const BADGE: Readonly<Record<EnvironmentTone, BadgeVariant>> = {
  ok: "success",
  attention: "warning",
  pending: "info",
  neutral: "ghost",
};

function FixRow(props: { readonly fix: EnvironmentFix; readonly onAsk: (fix: EnvironmentFix) => void }) {
  const fix = props.fix;
  return (
    <View testID={`env-fix-${fix.id}`} class="gap-2">
      <Separator />
      <View class="flex-row flex-wrap items-center gap-3">
        <StatusMark tone={fix.fixed ? "success" : "warning"} />
        <View class="flex-1 min-w-60 gap-1">
          <Text class="text-sm font-medium text-strong">{fix.title}</Text>
          <Text class="text-xs text-muted-foreground">{fix.fixed ?? fix.impact}</Text>
        </View>
        <If when={fix.fixed === null} else={<Badge variant="success">{t("console.env.recheckPassed")}</Badge>}>
          <Button size="sm" variant="outline" testID={`env-ask-${fix.id}`} onPress={() => props.onAsk(fix)}>
            {t("console.env.askAgent")}
          </Button>
        </If>
      </View>
    </View>
  );
}

function RuntimeCard(props: {
  readonly runtime: EnvironmentRuntime;
  readonly onAction: (runtimeId: string, action: string) => void;
}) {
  const rt = props.runtime;
  const facts: readonly (readonly [string, string | null])[] = [
    [t("console.env.login"), rt.login],
    [t("console.env.version"), rt.version],
    [t("console.env.wake"), rt.wake],
    [t("console.env.mail"), rt.mail],
    [t("console.env.mcp"), rt.mcp],
  ];
  return (
    <Card size="sm" class="flex-1 min-w-60 gap-2" testID={`env-runtime-${rt.id}`}>
      <CardHeader action={<Badge variant={BADGE[rt.tone]}>{rt.state}</Badge>}>
        <View class="flex-row items-center gap-2">
          <WorkerTile family={rt.family} label={rt.name} />
          <CardTitle>{rt.name}</CardTitle>
        </View>
      </CardHeader>
      <Each of={facts.filter(([, value]) => value !== null)} key={([label]) => label}>
        {fact => (
          <View class="flex-row items-center gap-2">
            <Text class="w-16 text-xs text-muted-foreground">{fact()[0]}</Text>
            <Text class="flex-1 text-sm text-foreground">{fact()[1] ?? ""}</Text>
          </View>
        )}
      </Each>
      <View class="flex-row flex-wrap gap-2">
        <Each of={rt.actions} key={action => action}>
          {action => (
            <Button size="sm" variant="ghost" onPress={() => props.onAction(rt.id, action())}>{action()}</Button>
          )}
        </Each>
      </View>
    </Card>
  );
}

function FactRows(props: { readonly facts: readonly EnvironmentFact[] }) {
  return (
    <Each of={props.facts} key={fact => fact.id}>
      {fact => (
        <View class="gap-2">
          <Separator />
          <View class="flex-row items-center gap-2">
            <StatusMark tone={MARK[fact().tone]} />
            <Text class="w-28 text-sm font-medium text-strong">{fact().label}</Text>
            <Text class="flex-1 text-sm text-foreground">{fact().value}</Text>
          </View>
        </View>
      )}
    </Each>
  );
}

function ChatTurn(props: { readonly turn: EnvironmentChatTurn }) {
  const open = signal(false);
  const turn = props.turn;
  return (
    <View class="gap-2">
      <Card variant="muted" size="xs" class="self-end max-w-80">
        <Text class="text-sm text-foreground">{turn.prompt}</Text>
      </Card>
      <If when={turn.tools.length}>
        <Button size="sm" variant="ghost" class="self-start" expanded={open()} onPress={() => open.update(v => !v)}>
          {t("console.env.tools", { count: turn.tools.length })}
        </Button>
        <If when={open()}>
          <Card variant="muted" size="xs" class="gap-1">
            <Each of={turn.tools} key={call => `${call.tool}:${call.target}`}>
              {call => (
                <Text class="font-mono text-xs text-muted-foreground">{`${call().tool} · ${call().target}`}</Text>
              )}
            </Each>
            <Each of={turn.change} key={line => line}>
              {line => <Text class="font-mono text-xs text-success-text">{line()}</Text>}
            </Each>
          </Card>
        </If>
      </If>
      <Text class="text-sm text-foreground">{turn.reply}</Text>
      <If when={turn.recheck}>{recheck => (
        <View class="flex-row">
          <Badge variant={recheck() === "passed" ? "success" : "danger"}>
            {t(recheck() === "passed" ? "console.env.recheckPassed" : "console.env.recheckFailed")}
          </Badge>
        </View>
      )}</If>
    </View>
  );
}

/** The environment chat drawer. Nothing is sent until the owner presses Send. */
function ChatDrawer(props: {
  readonly turns: readonly EnvironmentChatTurn[];
  readonly draft: () => string;
  readonly prefilled: () => boolean;
  readonly onDraft: (text: string) => void;
  readonly onClose: () => void;
  readonly onSend: () => void;
}) {
  return (
    <Card testID="env-drawer" class="w-96 gap-3 self-stretch">
      <CardHeader action={
        <Button size="icon-sm" variant="ghost" accessibilityLabel={t("console.env.close")} onPress={props.onClose}>
          <Icon name="x" />
        </Button>
      }>
        <View class="flex-row items-center gap-2">
          <WorkerTile family="claude" label="Claude" />
          <View class="gap-0.5">
            <CardTitle>{t("console.env.chatOpen")}</CardTitle>
            <Text class="text-xs text-muted-foreground">{t("console.env.drawerScope")}</Text>
          </View>
        </View>
      </CardHeader>
      <Scroll class="flex-1">
        <View class="gap-4">
          <Each of={props.turns} key={turn => turn.id}>{turn => <ChatTurn turn={turn()} />}</Each>
        </View>
      </Scroll>
      <If when={props.prefilled()}>
        <Text testID="env-prefilled" class="text-xs text-brand-text">{t("console.env.prefilled")}</Text>
      </If>
      <InputGroup>
        <InputGroupTextarea
          testID="env-drawer-input"
          value={props.draft()}
          placeholder={t("console.env.placeholder")}
          accessibilityLabel={t("console.env.placeholder")}
          class="min-h-24"
          onChange={(e) => props.onDraft(e.value)}
        />
        <InputGroupAddon align="block-end" class="justify-end">
          <Button testID="env-drawer-send" size="sm" disabled={!props.draft().trim()} onPress={props.onSend}>
            {t("console.env.send")}
          </Button>
        </InputGroupAddon>
      </InputGroup>
    </Card>
  );
}

/** The local agent environment (V3). It draws only what the model holds. */
export function EnvironmentOverview(props: { readonly view: EnvironmentView; readonly drawer?: boolean } & EnvironmentOverviewActions) {
  const view = () => props.view;
  const drawer = signal(props.drawer ?? false);
  const draft = signal("");
  const prefilled = signal(false);
  /** The owner typed in the draft; another repair must not overwrite it. */
  const edited = signal(false);
  const ask = (fix: EnvironmentFix) => {
    drawer.set(true);
    if (edited() && draft().trim()) return;
    draft.set(fix.prefill);
    prefilled.set(true);
    edited.set(false);
  };
  return (
    <View testID="environment-overview" class="flex-row gap-4">
      <View class="flex-1 min-w-0 gap-5">
        <View class="flex-row flex-wrap items-center gap-3">
          <View class="flex-1 min-w-60 gap-1">
            <Text class="text-xs font-medium text-muted-foreground">
              {[t("console.env.title"), view().checked ? t("console.env.checked", { time: view().checked ?? "" }) : null]
                .filter(Boolean).join(" · ")}
            </Text>
            <Text role="header" class="text-2xl font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
              {t("console.env.summary", { fix: openFixes(view()), handed: handedFixes(view()) })}
            </Text>
          </View>
          <Button size="sm" variant="outline" onPress={() => props.onRecheck?.()}>{t("console.env.recheck")}</Button>
          <Button size="sm" testID="env-drawer-toggle" onPress={() => drawer.update(open => !open)}>
            {t(drawer() ? "console.env.chatClose" : "console.env.chatOpen")}
          </Button>
        </View>
        <Card size="sm" class="gap-2" testID="env-fixes">
          <CardTitle>{t("console.env.fix")}</CardTitle>
          <Each of={view().fixes} key={fix => fix.id}>{fix => <FixRow fix={fix()} onAsk={ask} />}</Each>
        </Card>
        <View class="gap-3">
          <Text role="header" class="text-base font-semibold text-strong">{t("console.env.runtimes")}</Text>
          <View class="flex-row flex-wrap gap-3">
            <Each of={view().runtimes} key={rt => rt.id}>
              {rt => <RuntimeCard runtime={rt()} onAction={(id, action) => props.onRuntimeAction?.(id, action)} />}
            </Each>
          </View>
        </View>
        <Card size="sm" class="gap-2">
          <CardHeader action={<Text class="text-xs text-muted-foreground">{t("console.env.seatsNote")}</Text>}>
            <CardTitle>{t("console.env.seats")}</CardTitle>
          </CardHeader>
          <FactRows facts={view().seats} />
        </Card>
        <Card size="sm" class="gap-2">
          <CardTitle>{t("console.env.extras")}</CardTitle>
          <FactRows facts={view().extras} />
        </Card>
        <If when={view().reclaim}>{reclaim => (
          <Card size="sm" class="gap-2" testID="env-reclaim">
            <View class="flex-row items-center gap-2">
              <Text class="text-sm font-medium text-strong">{t("console.env.reclaim")}</Text>
              <Text class="text-sm font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>{reclaim().size}</Text>
              <Text class="flex-1 text-sm text-muted-foreground">{reclaim().what}</Text>
            </View>
            <CommandLine command={reclaim().command} />
          </Card>
        )}</If>
      </View>
      <If when={drawer()}>
        <ChatDrawer
          turns={view().chat}
          draft={draft}
          prefilled={prefilled}
          onDraft={(text) => { draft.set(text); prefilled.set(false); edited.set(text.trim().length > 0); }}
          onClose={() => drawer.set(false)}
          onSend={() => {
            props.onSend?.(draft());
            draft.set("");
            prefilled.set(false);
            edited.set(false);
          }}
        />
      </If>
    </View>
  );
}
