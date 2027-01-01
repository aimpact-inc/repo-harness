import { setFontScale, signal, Storage } from "nsh";

export const OPERATOR_ZOOM_STORAGE_KEY = "repo-harness:operator-zoom";

/** The text sizes that the user can step through, as a share of the normal size. */
export const ZOOM_STEPS = [0.8, 0.9, 1, 1.1, 1.25] as const;
export type Zoom = (typeof ZOOM_STEPS)[number];

const _zoom = signal<Zoom>(1);

export const zoom = (): Zoom => _zoom();

/** At the normal size the text follows the text size of the system. */
function apply(next: Zoom): void {
  _zoom.set(next);
  setFontScale(next === 1 ? "system" : next);
}

export function setZoom(next: Zoom): void {
  apply(next);
  void Storage.setItem(OPERATOR_ZOOM_STORAGE_KEY, String(next)).catch(() => {
    // The choice then lasts until the app closes.
  });
}

/** One step larger or smaller; the last step stays. */
export function stepZoom(by: 1 | -1): void {
  const next = ZOOM_STEPS[ZOOM_STEPS.indexOf(_zoom()) + by];
  if (next !== undefined) setZoom(next);
}

/** Restores the stored size once during startup. */
export async function hydrateZoom(): Promise<void> {
  try {
    const stored = Number(await Storage.getItem(OPERATOR_ZOOM_STORAGE_KEY));
    const known = ZOOM_STEPS.find((step) => step === stored);
    if (known !== undefined) apply(known);
  } catch {
    // Keep the normal size when storage is unavailable.
  }
}
