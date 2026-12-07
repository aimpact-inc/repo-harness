import { reduceMotion, Text, type JSX } from "nsh";
import { Button as BaseButton, Collapsible as BaseCollapsible } from "nsh/base";
import { Button } from "./button";
import { Icon } from "./icon";
import { cn, focusRing, motion } from "./utils";

export interface CollapsibleProps {
  open: boolean;
  /** Always shown: what opens it (a `CollapsibleTrigger`) and a summary beside it. */
  trigger: JSX.Element;
  testID?: string;
  class?: string;
  /** Shown while open, revealed with a height animation (none under reduced motion). */
  children?: JSX.Element;
}

/** shadcn/ui's Collapsible on `nsh/base`'s: unstyled, a trigger and the content it shows. */
export function Collapsible(props: CollapsibleProps) {
  return (
    <BaseCollapsible testID={props.testID} open={props.open} reveal={!reduceMotion()} class={props.class} content={props.children}>
      {props.trigger}
    </BaseCollapsible>
  );
}

export interface CollapsibleTriggerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  testID?: string;
  /**
   * `button` (default): a ghost button, its chevron before the words. `heading`: a list's group heading ("Working · 2 ⌄"),
   * small muted words with the chevron after them, as the Claude app's thread groups (kit extension).
   */
  look?: "button" | "heading";
  children: string;
}

/** A ghost button with a chevron that turns as the content opens, exposing `expanded` to screen readers. */
export function CollapsibleTrigger(props: CollapsibleTriggerProps) {
  if (props.look === "heading") return <HeadingTrigger {...props} />;
  return (
    <Button
      testID={props.testID}
      variant="ghost"
      size="sm"
      class="self-start -ml-2"
      accessibilityLabel={props.children}
      expanded={props.open}
      onPress={() => props.onOpenChange(!props.open)}
    >
      <Icon name="chevron-right" class={cn("text-muted-foreground transition-transform duration-200 motion-reduce:transition-none", props.open && "rotate-90")} />
      {props.children}
    </Button>
  );
}

function HeadingTrigger(props: CollapsibleTriggerProps) {
  return (
    <BaseButton
      testID={props.testID}
      accessibilityLabel={props.children}
      expanded={props.open}
      onPress={() => props.onOpenChange(!props.open)}
      class={cn("h-6 flex-row items-center gap-1 self-start rounded-sm px-1 hover:bg-accent", motion.color, focusRing)}
    >
      <Text class="text-xs font-medium text-muted-foreground">{props.children}</Text>
      <Icon name="chevron-down" class={cn("size-3.5 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none", !props.open && "-rotate-90")} />
    </BaseButton>
  );
}
