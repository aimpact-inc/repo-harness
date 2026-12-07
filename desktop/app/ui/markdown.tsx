import { type JSX } from "nsh";
import { TextView, type TextViewCustomNode, type TextViewImage } from "nsh/base";

export type MarkdownCustomNode = TextViewCustomNode;
export type MarkdownImage = TextViewImage;

export interface MarkdownProps {
  /** CommonMark with GFM; raw HTML and math stay off. */
  markdown: string;
  /** A fenced block in one of these languages renders through `renderCustom` under its `name`. */
  extensions?: readonly { readonly name: string; readonly language: string }[];
  /** A link press goes here; the view never opens a link itself. */
  onLinkPress?: (url: string) => void;
  renderCustom?: (node: MarkdownCustomNode) => JSX.Element;
  renderImage?: (image: MarkdownImage) => JSX.Element;
}

/**
 * A kit extension (shadcn/ui has none): `nsh/base`'s native markdown view, selectable, with a Copy action on each code
 * block. The view draws its text from the theme tokens; the caller supplies the blocks the kit cannot draw (diagrams,
 * images).
 */
export function Markdown(props: MarkdownProps) {
  return (
    <TextView
      markdown={props.markdown}
      options={{ html: false, math: false }}
      selectable
      links="report"
      onLinkPress={(e) => props.onLinkPress?.(e.url)}
      codeBlockActions={[{ id: "copy" }]}
      extensions={props.extensions ? [...props.extensions] : undefined}
      renderCustom={props.renderCustom}
      renderImage={props.renderImage}
    />
  );
}
