import { type ImageAsset } from "nsh";
import { Avatar as BaseAvatar } from "nsh/base";
import { cn } from "./utils";

export interface AvatarProps {
  /** Its initials are the fallback while the image loads, or without one. */
  name: string;
  src?: string | ImageAsset | null;
  /** `size-8` by default; `size-6` / `size-10` and so on. */
  class?: string;
  accessibilityLabel?: string;
}

/** shadcn/ui's Avatar (image with an initials fallback) on `nsh/base`'s: round, `bg-muted` behind the initials. */
export function Avatar(props: AvatarProps) {
  return (
    <BaseAvatar
      name={props.name}
      src={props.src}
      accessibilityLabel={props.accessibilityLabel ?? props.name}
      class={cn("size-8 shrink-0 overflow-hidden rounded-full", props.class)}
      fallbackClass="size-full items-center justify-center rounded-full bg-muted text-xs font-medium text-muted-foreground"
      imageClass="size-full"
    />
  );
}
