import { effect } from "nsh";
import { Application, isAvailable, Menu, type MenuItem } from "nsh/desktop";
import { operatorLocale, t, toggleOperatorLocale } from "../i18n";
import { cycleThemePreference, themePreference } from "../theme/theme";
import { setZoom, stepZoom, zoom, ZOOM_STEPS } from "../theme/zoom";

export interface AppMenuActions {
  readonly onChooseEditor: () => void;
  readonly onReload: () => void;
}

export function installApplicationMenu(actions: AppMenuActions): void {
  if (!isAvailable) return;

  effect(() => {
    const locale = operatorLocale();
    const theme = themePreference();
    const size = zoom();

    const appMenu: MenuItem = {
      label: "Repo Harness",
      submenu: [
        { role: "about", label: t("menu.about") },
        { type: "separator" },
        {
          label: t("menu.chooseEditor"),
          onSelect: actions.onChooseEditor,
        },
        {
          label: `${t("menu.theme")}: ${t(`theme.${theme}`)}`,
          shortcut: "mod+shift+t",
          onSelect: () => {
            cycleThemePreference();
          },
        },
        {
          label: locale === "en" ? "Switch to 中文" : "Switch to English",
          shortcut: "mod+shift+l",
          onSelect: () => {
            toggleOperatorLocale();
          },
        },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "showAll" },
        { type: "separator" },
        {
          role: "quit",
          onSelect: () => Application.quit(),
        },
      ],
    };

    const editMenu: MenuItem = {
      label: t("menu.edit"),
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    };

    const viewMenu: MenuItem = {
      label: t("menu.view"),
      submenu: [
        {
          label: t("menu.reload"),
          shortcut: "mod+r",
          onSelect: actions.onReload,
        },
        { type: "separator" },
        { label: t("menu.zoomIn"), shortcut: "mod+plus", disabled: size === ZOOM_STEPS.at(-1), onSelect: () => stepZoom(1) },
        { label: t("menu.zoomOut"), shortcut: "mod+minus", disabled: size === ZOOM_STEPS[0], onSelect: () => stepZoom(-1) },
        { label: `${t("menu.zoomReset")} (${Math.round(size * 100)}%)`, shortcut: "mod+0", disabled: size === 1, onSelect: () => setZoom(1) },
        { type: "separator" },
        { role: "toggleFullScreen" },
      ],
    };

    const windowMenu: MenuItem = {
      label: t("menu.window"),
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        { type: "separator" },
        { role: "close" },
      ],
    };

    Menu.setApplicationMenu([appMenu, editMenu, viewMenu, windowMenu]);
  });
}
