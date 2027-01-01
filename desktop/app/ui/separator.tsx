import { Separator as KitSeparator } from "nsh-design";

/** A rule between rows or groups, in `hairline` (`DESIGN.md` § 4). `border` stays the outline of a card or a control. */
export function Separator(props: { readonly class?: string; readonly orientation?: "horizontal" | "vertical" }) {
  return <KitSeparator orientation={props.orientation} class={`bg-hairline ${props.class ?? ""}`} />;
}

/** The rule between two `Item`s of a list. */
export function ItemSeparator(props: { readonly class?: string }) {
  return <Separator class={props.class} />;
}
