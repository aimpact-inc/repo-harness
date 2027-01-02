import { expect, open, test } from "nsh/test";

test("recognized obsolete installation offers one clear repair action", async () => {
  const app = await open("../test-entries/StartupRepairEntry.tsx", { width: 920, height: 620 });
  await app.waitFor("id:startup-repair-installation");
  expect(app.shows("id:startup-retry")).toBe(false);
  expect(app.shows("id:startup-copy-diagnostics")).toBe(true);
  expect(app.texts()).toContain("An older Repo Harness installation is no longer supported. Repair reinstalls its supported setup without removing your project files.");
  expect(app.texts()).toContain("Repair automatically");
  await app.press("id:startup-repair-installation");
  await app.waitUntil(() => app.texts().includes("1"));
});
