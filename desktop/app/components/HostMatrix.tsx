import { Text, View } from "nsh";
import type { SetupHost } from "@rh/core/setup/types";
import { t } from "../i18n";
import { Separator, Tooltip } from "../ui";
import { StatusMark, type StatusTone } from "./StatusMark";

export interface HostMatrixCell {
  readonly tone: StatusTone;
  /** The state in words, for the tooltip and a screen reader. */
  readonly label: string;
}

const COLUMN = "w-24 shrink-0 items-start";

const PROBLEM_INK: Readonly<Partial<Record<StatusTone, string>>> = {
  warning: "text-warning-text",
  destructive: "text-danger-text",
};

/** The host names over the columns of the `HostMatrixRow`s below, with the title of that group when there are several. */
export function HostMatrixHead(props: { readonly title?: string; readonly mono?: boolean; readonly hosts: readonly SetupHost[] }) {
  return (
    <View class="flex-row items-end gap-1 px-3">
      <View class="flex-1 min-w-0">
        <If when={props.title}>
          {(title) => (
            <Text
              role="header"
              accessibilityLevel={3}
              class={props.mono ? "font-mono text-xs font-medium text-muted-foreground" : "text-xs font-medium text-muted-foreground"}
            >
              {title()}
            </Text>
          )}
        </If>
      </View>
      <Each of={props.hosts} key={(host) => host}>
        {(host) => (
          <View class={COLUMN}>
            <Text class="text-xs text-muted-foreground">{t(`setup.host.${host()}`)}</Text>
          </View>
        )}
      </Each>
    </View>
  );
}

/** One item with its state on each host. A state that needs work says so in words beside its mark; the others are a mark alone. */
export function HostMatrixRow(props: {
  readonly testID?: string;
  readonly name: string;
  /** Words beside the name, such as a model. */
  readonly tag?: string;
  readonly detail?: string;
  readonly hosts: readonly SetupHost[];
  readonly cell: (host: SetupHost) => HostMatrixCell;
}) {
  return (
    <View testID={props.testID}>
      <Separator />
      <View class="flex-row items-center gap-1 px-3 py-2">
        <View class="flex-1 min-w-0 gap-0.5 pr-3">
          <View class="flex-row flex-wrap items-center gap-2">
            <Text class="font-mono text-sm font-medium text-strong">{props.name}</Text>
            <If when={props.tag}>
              {(tag) => <Text class="text-xs text-muted-foreground">{tag()}</Text>}
            </If>
          </View>
          <If when={props.detail}>
            {(detail) => <Text class="text-xs text-muted-foreground line-clamp-1">{detail()}</Text>}
          </If>
        </View>
        <Each of={props.hosts} key={(host) => host}>
          {(host) => {
            const cell = () => props.cell(host());
            return (
              <View class={COLUMN}>
                <Tooltip content={cell().label}>
                  <View
                    role="image"
                    accessibilityLabel={`${t(`setup.host.${host()}`)}: ${cell().label}`}
                    class="h-6 max-w-full flex-row items-center gap-1.5"
                  >
                    <StatusMark tone={cell().tone} />
                    <If when={PROBLEM_INK[cell().tone]}>
                      {(ink) => <Text class={`min-w-0 shrink text-xs line-clamp-1 ${ink()}`}>{cell().label}</Text>}
                    </If>
                  </View>
                </Tooltip>
              </View>
            );
          }}
        </Each>
      </View>
    </View>
  );
}
