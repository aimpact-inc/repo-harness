import { type JSX, View } from "nsh";

/** The height of the turn: the middle of the first row of what hangs on the line (`pt-2` and a 32pt row). */
const TURN = "absolute left-3 top-0 h-6 w-4 rounded-bl-lg border-b border-l border-border";
const STEM = "absolute left-3 bottom-0 border-l border-border";

export interface ThreadItemProps<T> {
  /** The mark that the line starts under, at most 24pt wide. */
  readonly icon: JSX.Element;
  readonly children?: JSX.Element;
  /** What came of it. Without one, no line is drawn. */
  readonly results: readonly T[];
  readonly resultKey: (result: T) => string;
  readonly result: (result: () => T) => JSX.Element;
  readonly testID?: string;
}

/** An item and what came of it: a thin line leaves its mark, runs down and turns into each result. */
export function ThreadItem<T>(props: ThreadItemProps<T>) {
  const last = () => (props.results.length === 0 ? null : props.resultKey(props.results.at(-1)!));
  return (
    <View testID={props.testID} class="min-w-0">
      <View class="relative flex-row gap-2">
        <View class="h-6 w-6 shrink-0 items-center justify-center">{props.icon}</View>
        <If when={props.results.length > 0}>
          <View class={`${STEM} top-7`} />
        </If>
        <View class="min-w-0 flex-1">{props.children}</View>
      </View>
      <Each of={props.results} key={props.resultKey}>
        {(result) => (
          <View class="relative min-w-0 pl-8 pt-2">
            <View class={TURN} />
            <If when={props.resultKey(result()) !== last()}>
              <View class={`${STEM} top-0`} />
            </If>
            {props.result(result)}
          </View>
        )}
      </Each>
    </View>
  );
}

/** What a message answers, as a small row above it: a short line leaves the row and turns down into the message. */
export function QuotedAbove(props: {
  readonly children: JSX.Element;
  /** Another quoted row stands above this one, so its line runs through. */
  readonly continues?: boolean;
  readonly testID?: string;
}) {
  return (
    <View testID={props.testID} class="relative min-h-8 min-w-0 flex-row items-center gap-2 pl-7">
      <View class="absolute bottom-0 left-3 top-4 w-3 rounded-tl-lg border-l border-t border-border" />
      <If when={props.continues}>
        <View class={`${STEM} top-0`} />
      </If>
      {props.children}
    </View>
  );
}
