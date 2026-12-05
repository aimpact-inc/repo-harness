import IbmPlexSans400 from "../../assets/fonts/ibm-plex-sans-latin-400-normal.woff2";
import IbmPlexSans500 from "../../assets/fonts/ibm-plex-sans-latin-500-normal.woff2";
import IbmPlexSans600 from "../../assets/fonts/ibm-plex-sans-latin-600-normal.woff2";
import JetBrainsMono400 from "../../assets/fonts/jetbrains-mono-latin-400-normal.woff2";
import JetBrainsMono500 from "../../assets/fonts/jetbrains-mono-latin-500-normal.woff2";
import SpaceGrotesk500 from "../../assets/fonts/space-grotesk-latin-500-normal.woff2";
import SpaceGrotesk600 from "../../assets/fonts/space-grotesk-latin-600-normal.woff2";
import SpaceGrotesk700 from "../../assets/fonts/space-grotesk-latin-700-normal.woff2";

// Referencing every weight keeps NSH asset bundler registering all fonts before frame 1.
export const REGISTERED_FONTS = [
  IbmPlexSans400,
  IbmPlexSans500,
  IbmPlexSans600,
  JetBrainsMono400,
  JetBrainsMono500,
  SpaceGrotesk500,
  SpaceGrotesk600,
  SpaceGrotesk700,
] as const;

export const FONT_SANS = IbmPlexSans400;
export const FONT_DISPLAY = SpaceGrotesk600;
export const FONT_DISPLAY_BOLD = SpaceGrotesk700;
export const FONT_MONO = JetBrainsMono400;
