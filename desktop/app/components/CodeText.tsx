import { Text } from "nsh";

/** One sentence in which the text between backticks is a command, drawn in the mono face. */
export function CodeText(props: { readonly children: string; readonly class?: string }) {
  return (
    <Text class={props.class}>
      {() =>
        props.children
          .split("`")
          .map((part, index) => (index % 2 === 0 ? part : <Text class="font-mono text-foreground">{part}</Text>))
      }
    </Text>
  );
}
