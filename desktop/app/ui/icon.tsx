import { Image, type ImageAsset } from "nsh";
import { cn, Foreground } from "./utils";
import bookOpenSvg from "../../assets/icons/book-open.svg";
import botSvg from "../../assets/icons/bot.svg";
import checkSvg from "../../assets/icons/check.svg";
import chevronDownSvg from "../../assets/icons/chevron-down.svg";
import chevronRightSvg from "../../assets/icons/chevron-right.svg";
import circleAlertSvg from "../../assets/icons/circle-alert.svg";
import circleCheckSvg from "../../assets/icons/circle-check.svg";
import circleDashedSvg from "../../assets/icons/circle-dashed.svg";
import circleDotSvg from "../../assets/icons/circle-dot.svg";
import circleXSvg from "../../assets/icons/circle-x.svg";
import circleSvg from "../../assets/icons/circle.svg";
import copySvg from "../../assets/icons/copy.svg";
import cpuSvg from "../../assets/icons/cpu.svg";
import externalLinkSvg from "../../assets/icons/external-link.svg";
import flaskConicalSvg from "../../assets/icons/flask-conical.svg";
import folderGit2Svg from "../../assets/icons/folder-git-2.svg";
import gitBranchSvg from "../../assets/icons/git-branch.svg";
import houseSvg from "../../assets/icons/house.svg";
import infoSvg from "../../assets/icons/info.svg";
import languagesSvg from "../../assets/icons/languages.svg";
import loaderCircleSvg from "../../assets/icons/loader-circle.svg";
import messageSquareSvg from "../../assets/icons/message-square.svg";
import minusSvg from "../../assets/icons/minus.svg";
import monitorSvg from "../../assets/icons/monitor.svg";
import moonSvg from "../../assets/icons/moon.svg";
import networkSvg from "../../assets/icons/network.svg";
import orbitSvg from "../../assets/icons/orbit.svg";
import panelLeftSvg from "../../assets/icons/panel-left.svg";
import plusSvg from "../../assets/icons/plus.svg";
import refreshCwSvg from "../../assets/icons/refresh-cw.svg";
import scaleSvg from "../../assets/icons/scale.svg";
import sparklesSvg from "../../assets/icons/sparkles.svg";
import squareKanbanSvg from "../../assets/icons/square-kanban.svg";
import squareTerminalSvg from "../../assets/icons/square-terminal.svg";
import sunSvg from "../../assets/icons/sun.svg";
import triangleAlertSvg from "../../assets/icons/triangle-alert.svg";
import webhookSvg from "../../assets/icons/webhook.svg";
import wrenchSvg from "../../assets/icons/wrench.svg";
import xSvg from "../../assets/icons/x.svg";

/**
 * The Lucide icons the app ships (ISC; `assets/icons`, kept byte-equal to the pinned `lucide-static` by
 * `scripts/sync-icons.mjs`), by their Lucide names. To add one, copy its SVG from `lucide-static/icons` and list it here.
 */
export type IconName =
  | "book-open"
  | "bot"
  | "check"
  | "chevron-down"
  | "chevron-right"
  | "circle"
  | "circle-alert"
  | "circle-check"
  | "circle-dashed"
  | "circle-dot"
  | "circle-x"
  | "copy"
  | "cpu"
  | "external-link"
  | "flask-conical"
  | "folder-git-2"
  | "git-branch"
  | "house"
  | "info"
  | "languages"
  | "loader-circle"
  | "message-square"
  | "minus"
  | "monitor"
  | "moon"
  | "network"
  | "orbit"
  | "panel-left"
  | "plus"
  | "refresh-cw"
  | "scale"
  | "sparkles"
  | "square-kanban"
  | "square-terminal"
  | "sun"
  | "triangle-alert"
  | "webhook"
  | "wrench"
  | "x";

const ICONS: Readonly<Record<IconName, ImageAsset>> = {
  "book-open": bookOpenSvg,
  "bot": botSvg,
  "check": checkSvg,
  "chevron-down": chevronDownSvg,
  "chevron-right": chevronRightSvg,
  "circle": circleSvg,
  "circle-alert": circleAlertSvg,
  "circle-check": circleCheckSvg,
  "circle-dashed": circleDashedSvg,
  "circle-dot": circleDotSvg,
  "circle-x": circleXSvg,
  "copy": copySvg,
  "cpu": cpuSvg,
  "external-link": externalLinkSvg,
  "flask-conical": flaskConicalSvg,
  "folder-git-2": folderGit2Svg,
  "git-branch": gitBranchSvg,
  "house": houseSvg,
  "info": infoSvg,
  "languages": languagesSvg,
  "loader-circle": loaderCircleSvg,
  "message-square": messageSquareSvg,
  "minus": minusSvg,
  "monitor": monitorSvg,
  "moon": moonSvg,
  "network": networkSvg,
  "orbit": orbitSvg,
  "panel-left": panelLeftSvg,
  "plus": plusSvg,
  "refresh-cw": refreshCwSvg,
  "scale": scaleSvg,
  "sparkles": sparklesSvg,
  "square-kanban": squareKanbanSvg,
  "square-terminal": squareTerminalSvg,
  "sun": sunSvg,
  "triangle-alert": triangleAlertSvg,
  "webhook": webhookSvg,
  "wrench": wrenchSvg,
  "x": xSvg,
};

export interface IconProps {
  name: IconName;
  /** Size and color, as shadcn/ui writes them on a Lucide icon: `size-4` (the default), `text-muted-foreground`. Without a
   * `text-*` color the icon takes its control's (`Foreground`): a button's icon is the color of its label. */
  class?: string;
  /** Read by screen readers; an icon without one is decorative and hidden from them. */
  accessibilityLabel?: string;
  testID?: string;
}

/** A template image takes its color from `tint-*`, not `text-*`: the one place a text color becomes an icon's. */
function tint(classes: string): string {
  return classes.replace(/(^|[\s:])text-/g, "$1tint-");
}

/** A Lucide icon drawn as a vector template image, tinted like the text beside it. */
export function Icon(props: IconProps) {
  const foreground = Foreground();
  const classes = () => {
    const own = props.class ?? "";
    const sized = /(^|\s)(size|w|h)-/.test(own) ? "" : "size-4";
    const colored = /(^|[\s:])text-/.test(own) ? "" : foreground;
    return tint(cn("shrink-0", sized, colored, own));
  };
  return (
    <Image
      testID={props.testID}
      src={ICONS[props.name]}
      accessible={Boolean(props.accessibilityLabel)}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityElementsHidden={!props.accessibilityLabel}
      class={classes()}
    />
  );
}
