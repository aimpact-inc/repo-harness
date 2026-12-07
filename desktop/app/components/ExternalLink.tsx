import { openUrl } from "nsh";
import { Button, Icon } from "../ui";

/** A `link` button that opens `href` in the browser, `external-link` after its label. */
export function ExternalLink(props: { readonly href: string; readonly label: string; readonly testID?: string }) {
  return (
    <Button
      testID={props.testID}
      variant="link"
      size="xs"
      role="link"
      accessibilityLabel={props.label}
      class="self-start px-0"
      onPress={() => {
        void openUrl(props.href).catch(() => {});
      }}
    >
      {props.label}
      <Icon name="external-link" class="size-3" />
    </Button>
  );
}
