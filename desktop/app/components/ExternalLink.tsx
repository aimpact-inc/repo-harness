import { openUrl } from "nsh";
import { Button, Icon } from "../ui";

/** A link out of the app: opens `href` in the browser; the trailing icon says it leaves the app. */
export function ExternalLink(props: { readonly href: string; readonly label: string; readonly testID?: string }) {
  return (
    <Button
      testID={props.testID}
      variant="link"
      role="link"
      accessibilityLabel={props.label}
      class="h-auto self-start px-0"
      onPress={() => {
        void openUrl(props.href).catch(() => {});
      }}
    >
      {props.label}
      <Icon name="external-link" class="size-3" />
    </Button>
  );
}
