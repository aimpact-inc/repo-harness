import type { PxColor } from "../features/board/office-sprites";

export const OFFICE_DAY_PALETTE: Readonly<Record<PxColor, string>> = {
  ink: "#1B2433",
  ink2: "#34445C",
  slate: "#5B6D85",
  mist: "#9AA9BC",
  cloud: "#DCE4EC",
  paper: "#FFF9EE",
  wall: "#F1E3C6",
  wallSh: "#DCC7A0",
  wood: "#A06C3C",
  woodDk: "#6B4526",
  floorA: "#C99A64",
  floorB: "#BD8D58",
  floorSh: "#99693C",
  deskTop: "#F0DDB6",
  deskFr: "#D3B888",
  skin: "#F3CBA2",
  skinSh: "#D99A72",
  shirt: "#3F5874",
  claude: "#D46A3B",
  claudeDk: "#92421F",
  codex: "#3A6FD0",
  codexDk: "#21458F",
  screen: "#5BB1F2",
  danger: "#E2453C",
  dangerDk: "#9C2621",
  warn: "#F3B53F",
  warnDk: "#9A6410",
  ok: "#43A86C",
  okDk: "#25784A",
  accent: "#F28C3A",
  leaf: "#5E9C43",
  sky: "#9FD0F2",
};

export const OFFICE_NIGHT_PALETTE: Readonly<Record<PxColor, string>> = {
  ink: "#0A0F18",
  ink2: "#1C2638",
  slate: "#34445A",
  mist: "#5D6E85",
  cloud: "#8C9AAE",
  paper: "#E8E2D4",
  wall: "#2B3850",
  wallSh: "#222D42",
  wood: "#6E5138",
  woodDk: "#3E2E20",
  floorA: "#433E48",
  floorB: "#3B3741",
  floorSh: "#29262E",
  deskTop: "#8E7E6A",
  deskFr: "#6A5D4E",
  skin: "#D3A684",
  skinSh: "#9E7258",
  shirt: "#344963",
  claude: "#C8643A",
  claudeDk: "#85401F",
  codex: "#4F84DC",
  codexDk: "#2A4F96",
  screen: "#78C8FF",
  danger: "#FF5B4F",
  dangerDk: "#A3302A",
  warn: "#FFC85A",
  warnDk: "#B5821F",
  ok: "#52C98E",
  okDk: "#2E8058",
  accent: "#FF9C4A",
  leaf: "#3E6B3B",
  sky: "#142440",
};

export function officePalette(night: boolean): Readonly<Record<PxColor, string>> {
  return night ? OFFICE_NIGHT_PALETTE : OFFICE_DAY_PALETTE;
}

export type BossIconToken =
  | "stickDk"
  | "stick"
  | "leaf"
  | "leafDk"
  | "accent"
  | "carrotMid"
  | "carrotDk"
  | "red"
  | "steel"
  | "navy"
  | "silver"
  | "gold";

export function bossIconColor(tokenName: BossIconToken, night: boolean): string {
  const px = officePalette(night);
  const map: Readonly<Record<BossIconToken, string>> = {
    stickDk: "#5C3D22",
    stick: "#8E6440",
    leaf: "#43A047",
    leafDk: "#2E7D33",
    accent: px.accent,
    carrotMid: "#CC5F1C",
    carrotDk: "#A54B15",
    red: "#DC2626",
    steel: "#51647B",
    navy: "#14202E",
    silver: "#9DACBC",
    gold: "#E3A008",
  };
  return map[tokenName];
}
