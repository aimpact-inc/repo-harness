import { colorScheme, reduceMotion, setColorScheme, signal, Storage } from "nsh";

export type ThemePreference = "system" | "light" | "dark";

export const OPERATOR_THEME_STORAGE_KEY = "repo-harness:operator-theme";

const _themePreference = signal<ThemePreference>("system");

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === "system" || value === "light" || value === "dark";
}

function applyNativeColorScheme(pref: ThemePreference): void {
  setColorScheme(pref);
}

/** Reactive active user preference (`"system" | "light" | "dark"`). */
export function themePreference(): ThemePreference {
  return _themePreference();
}

/** Reactive resolved scheme (`"light" | "dark"`). */
export function resolvedColorScheme(): "light" | "dark" {
  return colorScheme();
}

/** Reactive reduced-motion duration helper: snaps to `0` when system Reduce Motion is active. */
export function motionMs(defaultMs: number): number {
  return reduceMotion() ? 0 : defaultMs;
}

/** Updates preference, applies native NSH color scheme, and persists asynchronously. */
export function setThemePreference(next: ThemePreference): void {
  _themePreference.set(next);
  applyNativeColorScheme(next);
  void Storage.setItem(OPERATOR_THEME_STORAGE_KEY, next).catch(() => {
    // Ignore unavailable storage during ephemeral/test hosts.
  });
}

/** Cycles `system` -> `light` -> `dark` -> `system`. */
export function cycleThemePreference(): ThemePreference {
  const order: readonly ThemePreference[] = ["system", "light", "dark"];
  const current = _themePreference();
  const next = order[(order.indexOf(current) + 1) % order.length] ?? "system";
  setThemePreference(next);
  return next;
}

/** Restores persisted theme preference once during startup. */
export async function hydrateThemePreference(): Promise<void> {
  try {
    const stored = await Storage.getItem(OPERATOR_THEME_STORAGE_KEY);
    if (isThemePreference(stored)) {
      _themePreference.set(stored);
      applyNativeColorScheme(stored);
    }
  } catch {
    // Keep system default when storage is unavailable.
  }
}
