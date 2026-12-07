import { context, View, type JSX, type ViewRef } from "nsh";
import { Tab as BaseTab, Tabs as BaseTabs } from "nsh/base";
import { cn, focusRing, Foreground, motion, renderContent } from "./utils";

/**
 * `default`: shadcn/ui's segmented list (a `muted` track, the chosen tab a raised `background` thumb sliding between
 * them). `line`: shadcn/ui's underline tabs. `chips`: the track without its fill, for a panel's tab strip (the
 * Claude app's side panel).
 */
export type TabsListVariant = "default" | "line" | "chips";

interface TabsState {
  value: () => string | undefined;
  select: (value: string) => void;
}

const TabsContext = context<TabsState>({ value: () => undefined, select: () => {} });
const ListVariant = context<() => TabsListVariant>(() => "default");

export interface TabsProps {
  value: string | undefined;
  onValueChange: (value: string) => void;
  class?: string;
  children?: JSX.Element;
}

/** shadcn/ui's Tabs: the chosen tab's `value`; holds a `TabsList` and the `TabsContent` of each tab. */
export function Tabs(props: TabsProps) {
  return (
    <TabsContext.Provider
      value={{ value: () => props.value, select: (value) => props.onValueChange(value) }}
    >
      <View class={cn("gap-2", props.class)}>{props.children}</View>
    </TabsContext.Provider>
  );
}

const LIST_CLASSES: Readonly<Record<TabsListVariant, string>> = {
  default: "h-9 flex-row items-center self-start rounded-lg bg-muted p-[3px]",
  line: "h-9 flex-row items-center gap-1 self-start border-b border-border",
  chips: "flex-row items-center gap-1 min-w-0",
};

const INDICATOR_CLASSES: Readonly<Record<TabsListVariant, string>> = {
  default: "inset-y-[3px] rounded-md bg-background shadow-sm dark:border dark:border-input dark:bg-input/30",
  line: "bottom-0 h-0.5 bg-foreground",
  chips: "inset-y-0 rounded-md border border-border bg-background shadow-xs dark:border-input dark:bg-input/30",
};

export interface TabsListProps {
  variant?: TabsListVariant;
  accessibilityLabel?: string;
  testID?: string;
  /** Layout only (`w-full` makes the tabs share the width). */
  class?: string;
  children?: JSX.Element;
}

/** The row of `TabsTrigger`s on `nsh/base`'s `Tabs` (a WAI-ARIA tab list: arrows move, the indicator slides). */
export function TabsList(props: TabsListProps) {
  const variant = () => props.variant ?? "default";
  return (
    <ListVariant.Provider value={variant}>
      <BaseTabs
        testID={props.testID}
        orientation="horizontal"
        accessibilityLabel={props.accessibilityLabel}
        indicatorClass={INDICATOR_CLASSES[variant()]}
        class={cn(LIST_CLASSES[variant()], props.class)}
      >
        {props.children}
      </BaseTabs>
    </ListVariant.Provider>
  );
}

export interface TabsTriggerProps {
  value: string;
  disabled?: boolean;
  accessibilityLabel?: string;
  testID?: string;
  ref?: ViewRef | ((node: ViewRef) => void);
  /** Size and spacing over the variant's (shadcn/ui's `className`): room for a close button, a maximum width. */
  class?: string;
  /** Text on one line, optionally with a Lucide `Icon` and a count `Badge`. */
  children?: JSX.Element;
}

export function TabsTrigger(props: TabsTriggerProps) {
  const tabs = TabsContext();
  const variant = ListVariant();
  const selected = () => tabs.value() === props.value;
  const color = () => (selected() ? "text-foreground" : "text-muted-foreground");
  return (
    <BaseTab
      testID={props.testID}
      selected={selected()}
      disabled={Boolean(props.disabled)}
      accessibilityLabel={props.accessibilityLabel}
      ref={props.ref}
      onPress={() => tabs.select(props.value)}
      class={cn(
        "flex-row items-center justify-center gap-1.5 rounded-md px-2 disabled:opacity-50",
        variant() === "chips" ? "h-8 gap-1 px-2 hover:bg-accent" : variant() === "line" ? "h-full px-2" : "h-full flex-auto",
        motion.color,
        focusRing,
        props.class,
      )}
    >
      <Foreground.Provider value={color()}>
        {/* A function, so the label's color follows the selection. */}
        {() => renderContent(props.children, cn("min-w-0 shrink text-sm font-medium line-clamp-1", color()))}
      </Foreground.Provider>
    </BaseTab>
  );
}

/** A tab's panel: shown while its tab is chosen. */
export function TabsContent(props: { value: string; testID?: string; class?: string; children?: JSX.Element }) {
  const tabs = TabsContext();
  return (
    <If when={tabs.value() === props.value}>
      <View testID={props.testID} class={cn("flex-1", props.class)}>
        {props.children}
      </View>
    </If>
  );
}
