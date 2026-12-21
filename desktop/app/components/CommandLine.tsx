import { Clipboard, signal, Text } from "nsh";
import { t } from "../i18n";
import { Button, Card, Icon, type ButtonSize, type ButtonVariant } from "../ui";

export interface CopyButtonProps {
  readonly value: string;
  /** The idle label (default: the app's "Copy"). */
  readonly label?: string;
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
  readonly testID?: string;
}

/** Copies `value` to the clipboard; the label says `Copied` or `Copy failed` for 1.8 s, then returns. */
export function CopyButton(props: CopyButtonProps) {
  const status = signal<"idle" | "copied" | "failed">("idle");
  const settle = (next: "copied" | "failed") => {
    status.set(next);
    setTimeout(() => status.set("idle"), 1800);
  };
  const copy = () => {
    void Clipboard.writeText(props.value).then(
      (res) => settle(res === "failed" ? "failed" : "copied"),
      () => settle("failed"),
    );
  };
  return (
    <Button testID={props.testID} variant={props.variant ?? "outline"} size={props.size ?? "sm"} onPress={copy}>
      <Icon name={status() === "copied" ? "check" : "copy"} />
      {status() === "copied"
        ? t("copy.copied")
        : status() === "failed"
          ? t("copy.failed")
          : (props.label ?? t("copy.idle"))}
    </Button>
  );
}

/** A shell command on one `muted` line, `$`-prompted in the mono face. In a narrow panel the copy button goes below. */
export function CommandLine(props: { readonly command: string; readonly copyLabel?: string }) {
  return (
    <Card variant="muted" size="xs" class="flex-row flex-wrap items-center gap-x-2 py-1 pl-3 pr-1">
      <Text class="font-mono text-xs text-muted-foreground">$</Text>
      <Text class="min-w-40 flex-1 font-mono text-xs text-foreground">{props.command}</Text>
      <CopyButton value={props.command} label={props.copyLabel} variant="ghost" />
    </Card>
  );
}
