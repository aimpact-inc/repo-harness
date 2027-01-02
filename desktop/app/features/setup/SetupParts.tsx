import { signal, Text, View, type JSX } from "nsh";
import type { SetupCheck, SetupCheckStatus, SetupHost, SetupHostFacts } from "@rh/core/setup/types";
import type { EnvironmentChatRecheckState } from "@rh/core/operator/environment-chat";
import { CommandLine } from "../../components/CommandLine";
import { isOperatorMessageKey, t, type OperatorMessageKey } from "../../i18n";
import type { SemanticTone } from "../../theme/tokens";
import {
  Badge,
  Button,
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
  Collapsible,
  Icon,
  Separator,
  type IconName,
} from "../../ui";
import { RECHECK_BADGE } from "../environment/environment-chat-api";
import { hostSentence } from "./setup-api";

export const CHECK_TONE: Readonly<Record<SetupCheckStatus, SemanticTone>> = {
  ok: "ok",
  warn: "warning",
  fail: "danger",
  needs_agent: "warning",
  na: "neutral",
};

export const hostName = (host: SetupHost) => t(`setup.host.${host}`);

export function hostSentenceText(facts: SetupHostFacts): string {
  const sentence = hostSentence(facts);
  switch (sentence.kind) {
    case "package":
      return t(`setup.host.piPackage.${sentence.status}`);
    case "not_reported":
      return t("setup.host.notReported", { host: hostName(facts.host) });
    case "not_detected":
      return t("setup.host.notDetected");
    case "not_inspected":
      return t("setup.host.notInspected");
    case "not_configured":
      return t("setup.host.notConfigured", {
        managed: sentence.managed,
        expected: sentence.expected,
      });
    case "connected": {
      const parts = [
        t("setup.host.connected", {
          managed: sentence.managed,
          expected: sentence.expected,
        }),
      ];
      if (sentence.mismatches > 0) {
        parts.push(
          sentence.mismatches === 1
            ? t("setup.host.mismatchOne")
            : t("setup.host.mismatches", { count: sentence.mismatches }),
        );
      } else if (sentence.projection === null) {
        parts.push(t("setup.host.notCompared"));
      }
      return parts.join(" · ");
    }
  }
}

export function hostTone(facts: SetupHostFacts): SemanticTone {
  if (facts.host === "pi") {
    return facts.package_check === null ? "neutral" : CHECK_TONE[facts.package_check];
  }
  return facts.adapter_check === null ? "neutral" : CHECK_TONE[facts.adapter_check];
}

// A status mark is a Lucide icon in the status's text step, so it holds 4.5:1 beside its words.
const TONE_MARK: Readonly<Record<SemanticTone, { readonly icon: IconName; readonly class: string }>> = {
  ok: { icon: "circle-check", class: "text-success-text" },
  warning: { icon: "triangle-alert", class: "text-warning-text" },
  danger: { icon: "circle-x", class: "text-danger-text" },
  neutral: { icon: "minus", class: "text-muted-foreground" },
  unknown: { icon: "circle-alert", class: "text-muted-foreground" },
  info: { icon: "info", class: "text-info-text" },
  codex: { icon: "info", class: "text-info-text" },
  accent: { icon: "info", class: "text-brand-text" },
  claude: { icon: "info", class: "text-brand-text" },
};

export function StatusMark(props: { readonly tone: SemanticTone }) {
  return <Icon name={TONE_MARK[props.tone].icon} class={`size-3.5 ${TONE_MARK[props.tone].class}`} />;
}

/** A list row under a hairline rule. */
export function Row(props: { readonly class?: string; readonly children?: JSX.Element }) {
  return (
    <View>
      <Separator />
      <View class={props.class}>{props.children}</View>
    </View>
  );
}

export function SectionHeading(props: {
  readonly title: string;
  readonly subtitle?: string;
  readonly right?: JSX.Element;
}) {
  return (
    <CardHeader class="flex-row items-center justify-between gap-3">
      <View class="flex-1 min-w-0 gap-1.5">
        <CardTitle>{props.title}</CardTitle>
        <If when={props.subtitle}>{(sub) => <CardDescription>{sub()}</CardDescription>}</If>
      </View>
      {props.right}
    </CardHeader>
  );
}

/** The repair entry of the environment chat on a check row, and the newest recheck of that check. */
export interface CheckRepair {
  readonly onRepair: (check: SetupCheck) => void;
  readonly recheck: (checkId: string) => EnvironmentChatRecheckState | null;
  readonly blocked?: (checkId:string)=>boolean;
  readonly direct?: boolean;
  /** The recheck passed after the shown snapshot was collected, so the row's own status is out of date. */
  readonly fixed: (checkId: string) => boolean;
}

/** A check in the owner's words. The service's own title is for a technical reader, so it stands in the details only. */
export function checkWords(id: string): string {
  const key = `setup.checkTitle.${id}`;
  return t(isOperatorMessageKey(key) ? key : "setup.check.unnamed");
}

export function CheckRow(props: { readonly check: SetupCheck; readonly repair?: CheckRepair; readonly onViewTools?: () => void }) {
  const open = signal(false);
  const recheck = () => props.repair?.recheck(props.check.id) ?? null;
  const fixed = () => props.repair?.fixed(props.check.id) ?? false;
  const askable = () => ((props.check.status === "needs_agent" || (props.repair?.direct && props.check.status === "fail")) && !fixed() ? props.repair : undefined);
  return (
    <Row class="py-2.5">
      <Collapsible
        open={open()}
        class="gap-1.5"
        trigger={
          <View class="gap-1.5">
            <View class="flex-row flex-wrap items-center gap-2">
              <StatusMark tone={fixed() ? "ok" : CHECK_TONE[props.check.status]} />
              <Text class="flex-1 min-w-60 text-sm font-medium text-strong">{checkWords(props.check.id)}</Text>
              <If
                when={recheck()}
                else={
                  <If when={askable() === undefined}>
                    <Text class="text-xs text-muted-foreground">
                      {t(`setup.check.status.${props.check.status}`)}
                    </Text>
                  </If>
                }
              >
                {(state) => (
                  <View>
                    <Badge testID={`check-recheck-${props.check.id}`} variant={RECHECK_BADGE[state()]}>
                      {t(`environment.chat.recheck.${state()}` as OperatorMessageKey)}
                    </Badge>
                  </View>
                )}
              </If>
              <If when={askable()}>
                {(repair) => (
                  <Button
                    testID={`check-repair-${props.check.id}`}
                    size="sm"
                    variant="outline"
                    disabled={repair().blocked?.(props.check.id)??false}
                    onPress={() => repair().onRepair(props.check)}
                  >
                    <Icon name="bot" />
                    {t(repair().direct?"environment.chat.repairDirect":"environment.chat.repair")}
                  </Button>
                )}
              </If>
              <If when={props.onViewTools}>
                <Button testID={`check-tools-${props.check.id}`} size="sm" variant="ghost" onPress={props.onViewTools}>
                  {t("nav.tools")}
                </Button>
              </If>
              <Button
                testID={`check-details-${props.check.id}`}
                size="sm"
                variant="ghost"
                expanded={open()}
                onPress={() => open.set(!open())}
              >
                <Icon name={open() ? "chevron-down" : "chevron-right"} class="text-muted-foreground" />
                {t("setup.check.details")}
              </Button>
            </View>
            <If when={askable() === undefined && !fixed() ? props.check.command : null}>
              {(command) => (
                <View class="pl-6">
                  <CommandLine command={command()} />
                </View>
              )}
            </If>
          </View>
        }
      >
        <View class="pl-6 gap-1.5">
          <Text class="text-xs text-muted-foreground">{props.check.title}</Text>
          <Card variant="muted" size="xs">
            <Text class="font-mono text-xs text-foreground">{props.check.detail}</Text>
          </Card>
          <If when={askable() !== undefined ? props.check.command : null}>
            {(command) => <CommandLine command={command()} />}
          </If>
        </View>
      </Collapsible>
    </Row>
  );
}
