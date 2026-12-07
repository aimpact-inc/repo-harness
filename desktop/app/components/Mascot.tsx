import { Image } from "nsh";
import BuddyAlert from "../../assets/mascots/buddy-alert.svg";
import BuddyHappy from "../../assets/mascots/buddy-happy.svg";
import BuddyParty from "../../assets/mascots/buddy-party.svg";
import BuddyReading from "../../assets/mascots/buddy-reading.svg";
import BuddySearch from "../../assets/mascots/buddy-search.svg";
import BuddySleep from "../../assets/mascots/buddy-sleep.svg";
import BuddyWrench from "../../assets/mascots/buddy-wrench.svg";
import Buddy from "../../assets/mascots/buddy.svg";
import Bug from "../../assets/mascots/bug.svg";
import CloudOff from "../../assets/mascots/cloud-off.svg";
import DonkeyBags from "../../assets/mascots/donkey-bags.svg";
import DonkeyHappy from "../../assets/mascots/donkey-happy.svg";
import Donkey from "../../assets/mascots/donkey.svg";
import HookCap from "../../assets/mascots/hook-cap.svg";
import HookCarrot from "../../assets/mascots/hook-carrot.svg";
import Hook from "../../assets/mascots/hook.svg";
import Terminal from "../../assets/mascots/terminal.svg";

export type MascotName =
  | "buddy"
  | "buddy-happy"
  | "buddy-alert"
  | "buddy-reading"
  | "buddy-search"
  | "buddy-sleep"
  | "buddy-wrench"
  | "buddy-party"
  | "bug"
  | "cloud-off"
  | "donkey"
  | "donkey-happy"
  | "donkey-bags"
  | "hook"
  | "hook-cap"
  | "hook-carrot"
  | "terminal";

const MASCOT_ASSETS = {
  buddy: Buddy,
  "buddy-happy": BuddyHappy,
  "buddy-alert": BuddyAlert,
  "buddy-reading": BuddyReading,
  "buddy-search": BuddySearch,
  "buddy-sleep": BuddySleep,
  "buddy-wrench": BuddyWrench,
  "buddy-party": BuddyParty,
  bug: Bug,
  "cloud-off": CloudOff,
  donkey: Donkey,
  "donkey-happy": DonkeyHappy,
  "donkey-bags": DonkeyBags,
  hook: Hook,
  "hook-cap": HookCap,
  "hook-carrot": HookCarrot,
  terminal: Terminal,
} as const;

export interface MascotProps {
  readonly name: MascotName;
  readonly size?: number;
  readonly class?: string;
}

export function Mascot(props: MascotProps) {
  const size = () => props.size ?? 72;
  return (
    <Image
      src={MASCOT_ASSETS[props.name]}
      class={props.class}
      style={{ width: size(), height: size(), flexShrink: 0 }}
    />
  );
}
