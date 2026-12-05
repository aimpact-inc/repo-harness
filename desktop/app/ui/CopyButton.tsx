import { Clipboard, signal } from "nsh";
import { t } from "../i18n";
import { RhButton, type RhButtonSize, type RhButtonVariant } from "./index";

export interface CopyButtonProps {
  readonly value: string;
  readonly label?: string;
  readonly variant?: RhButtonVariant;
  readonly size?: RhButtonSize;
  readonly testID?: string;
}

export function CopyButton(props: CopyButtonProps) {
  const status = signal<"idle" | "copied" | "failed">("idle");

  const handleCopy = () => {
    void Clipboard.writeText(props.value)
      .then((res) => {
        status.set(res === "failed" ? "failed" : "copied");
        setTimeout(() => status.set("idle"), 1800);
      })
      .catch(() => {
        status.set("failed");
        setTimeout(() => status.set("idle"), 1800);
      });
  };

  const idleLabel = () => props.label ?? t("copy.idle");

  return (
    <RhButton
      testID={props.testID}
      variant={props.variant ?? "outline"}
      size={props.size ?? "sm"}
      icon={status() === "copied" ? "check" : "copy"}
      label={
        status() === "copied"
          ? t("copy.copied")
          : status() === "failed"
            ? t("copy.failed")
            : idleLabel()
      }
      onPress={handleCopy}
    />
  );
}
