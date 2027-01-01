import { Text, View, type JSX } from "nsh";

/** One setting: its name and one line about it at the left, its control at the right. A wide control wraps under the name. */
export function SettingRow(props: {
  readonly title: string;
  readonly hint?: string | null;
  /** Badges beside the name. */
  readonly mark?: JSX.Element;
  readonly children?: JSX.Element;
}) {
  return (
    <View class="flex-row flex-wrap items-center justify-between gap-x-6 gap-y-3">
      <View class="flex-1 min-w-60 gap-1">
        <View class="flex-row flex-wrap items-center gap-2">
          <Text role="header" accessibilityLevel={2} class="text-sm font-medium text-strong">{props.title}</Text>
          {props.mark}
        </View>
        <If when={props.hint}>{(hint) => <Text class="text-xs text-muted-foreground">{hint()}</Text>}</If>
      </View>
      {props.children}
    </View>
  );
}
