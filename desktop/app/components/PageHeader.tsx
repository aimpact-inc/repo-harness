import { Text, View, type JSX } from "nsh";
import { FONT_DISPLAY } from "../theme/fonts";

/** The heading of a page (`DESIGN.md` § 2 "page title"): its name, one line about it, its actions, and its view controls. */
export function PageHeader(props: {
  readonly title: string;
  readonly titleID?: string;
  readonly subtitle?: string | null;
  readonly subtitleID?: string;
  readonly actions?: JSX.Element;
  /** The row of tabs and filters under the title. */
  readonly children?: JSX.Element;
}) {
  return (
    <View class="gap-4">
      <View class="flex-row items-start gap-3">
        <View class="flex-1 min-w-0 gap-1">
          <Text testID={props.titleID} role="header" accessibilityLevel={1} class="text-xl font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
            {props.title}
          </Text>
          <If when={props.subtitle}>
            {(words) => <Text testID={props.subtitleID} class="text-xs text-muted-foreground">{words()}</Text>}
          </If>
        </View>
        {props.actions}
      </View>
      {props.children}
    </View>
  );
}
