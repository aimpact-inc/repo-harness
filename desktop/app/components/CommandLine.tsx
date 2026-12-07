import { Clipboard, signal, Text, View } from "nsh";
import { t } from "../i18n";
import { Button, Card, Icon, type ButtonSize, type ButtonVariant } from "../ui";

export interface CopyButtonProps {
  readonly value: string;
  /** The idle label (default: "Copy"). */
  readonly label?: string;
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
  readonly testID?: string;
}

const STATUS_RESET_MS = 1800;

/** Copies `value` to the clipboard; for 1.8 s its label says whether the copy worked. */
export function CopyButton(props: CopyButtonProps) {
  const status = signal<"idle" | "copied" | "failed">("idle");

  const show = (next: "copied" | "failed") => {
    status.set(next);
    setTimeout(() => status.set("idle"), STATUS_RESET_MS);
  };

  const label = () =>
    status() === "copied" ? t("copy.copied") : status() === "failed" ? t("copy.failed") : props.label ?? t("copy.idle");

  return (
    <Button
      testID={props.testID}
      variant={props.variant ?? "outline"}
      size={props.size ?? "sm"}
      onPress={() => {
        void Clipboard.writeText(props.value)
          .then((res) => show(res === "failed" ? "failed" : "copied"))
          .catch(() => show("failed"));
      }}
    >
      <Icon name={status() === "copied" ? "check" : "copy"} />
      {label()}
    </Button>
  );
}

/** A shell command on one line in a muted well, `$` before it and a `CopyButton` after it. */
export function CommandLine(props: { readonly command: string; readonly copyLabel?: string }) {
  return (
    <Card variant="muted" size="xs" class="flex-row items-center justify-between py-1 pr-1">
      <View class="min-w-0 flex-1 flex-row items-baseline gap-2">
        <Text class="font-mono text-sm text-muted-foreground">$</Text>
        <Text class="min-w-0 flex-1 font-mono text-sm text-foreground">{props.command}</Text>
      </View>
      <CopyButton value={props.command} label={props.copyLabel} variant="ghost" />
    </Card>
  );
}
