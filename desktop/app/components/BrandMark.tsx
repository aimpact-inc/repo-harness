import { Image } from "nsh";
import CarrotMark from "../../assets/logos/repo-harness-carrot-mark-transparent.svg";

/** The repo-harness carrot mark: a full-color brand image, so it is not a tinted `Icon`. */
export function BrandMark(props: { readonly class?: string }) {
  return (
    <Image src={CarrotMark} accessibilityElementsHidden class={props.class ?? "size-7"} />
  );
}
