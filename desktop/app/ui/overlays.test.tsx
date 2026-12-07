import { describe, expect, open, test } from "nsh/test";

/** What a screen reader finds: the role and name of each element in the tree. */
type Node = { role?: string | null; name?: string | null; label?: string | null; children: readonly Node[] };

/**
 * Every control in the tree without a name. The headless tree lists only views with a role or a label, so it cannot show
 * how UI Automation maps an unnamed pressable view (a Button): the Windows UIA walk does (win2 150% run). This catches a
 * kit control that lost its name, such as a submenu's row.
 */
function unnamedPressables(node: Node | null): string[] {
  if (node === null) return [];
  const own = ["button", "menuitem", "combobox"].includes(node.role ?? "") && !(node.name ?? node.label) ? [node.role!] : [];
  return [...own, ...node.children.flatMap(unnamedPressables)];
}

const OPEN = { platform: "windows", width: 1000, height: 700, colorScheme: "light" } as const;

describe("the kit's overlays for screen readers (byok-sdk#2516, Windows 150 % run)", () => {
  test("a Dialog is named by its title over the kit's own backdrop, which a press or Escape closes it from", async () => {
    const app = await open("./overlays.fixture.tsx", OPEN);
    await app.press("id:open-dialog");
    await app.waitFor("id:demo-dialog");
    expect(app.accessibility("id:demo-dialog")?.role).toBe("dialog");
    expect(app.accessibility("id:demo-dialog")?.name).toBe("Rename");
    expect(app.layout("id:demo-dialog-backdrop")).not.toBeNull();
    expect(unnamedPressables(app.accessibility())).toEqual([]);

    await app.press("id:demo-dialog-backdrop", { position: { x: 20, y: 20 } });
    await app.waitFor("id:demo-dialog", { state: "gone" });
    await app.press("id:open-dialog");
    await app.waitFor("id:demo-dialog");
    await app.keyboard.press("escape");
    await app.waitFor("id:demo-dialog", { state: "gone" });
  });

  test("a dialog a menu item opens takes the first Escape: the menu holds no keys on its way out", async () => {
    const app = await open("./overlays.fixture.tsx", OPEN);
    await app.press("id:open-menu");
    await app.press("id:demo-rename");
    await app.waitFor("id:demo-dialog");
    await app.keyboard.press("escape");
    await app.waitFor("id:demo-dialog", { state: "gone" });
  });

  test("a Sheet on the same layer is named, and its ✕ takes the focus so Escape closes it", async () => {
    const app = await open("./overlays.fixture.tsx", OPEN);
    await app.press("id:open-sheet");
    await app.waitFor("id:demo-sheet-close");
    expect(app.accessibility("id:demo-sheet")?.name).toBe("Details");
    expect(unnamedPressables(app.accessibility())).toEqual([]);
    await app.keyboard.press("escape");
    await app.waitFor("id:demo-sheet", { state: "gone" });
  });

  test("a Select's testID names its combobox (the AutomationId UI Automation reports)", async () => {
    const app = await open("./overlays.fixture.tsx", OPEN);
    const select = app.accessibility("id:demo-select");
    expect(select?.role).toBe("combobox");
    expect(select?.name).toBe("Fruit");
  });

  test("an uncontrolled Select's trigger shows the option picked last", async () => {
    const app = await open("./overlays.fixture.tsx", OPEN);
    expect(app.shows("id:free-select >> text:Red")).toBe(true);
    await app.press("id:free-select");
    await app.press("role:option[Green]");
    await app.waitFor("id:free-select >> text:Green");
  });

  test("a DropdownMenuSub's row is a menu item named by its label, and opens its items", async () => {
    const app = await open("./overlays.fixture.tsx", OPEN);
    await app.press("id:open-menu");
    await app.waitFor("role:menuitem[File]");
    expect(app.shows("role:menuitem[View]")).toBe(true);
    expect(app.accessibility("id:demo-sub-view")?.role).toBe("menuitem");
    expect(unnamedPressables(app.accessibility())).toEqual([]);
    await app.press("role:menuitem[View]");
    await app.press("role:menuitem[Zoom]");
    await app.waitFor("text:Chosen: zoom");
  });
});
