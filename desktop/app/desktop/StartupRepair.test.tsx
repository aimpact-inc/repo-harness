import { expect, open, test } from "nsh/test";

test("recognized obsolete installation offers one clear repair action", async () => {
  const app = await open("../test-entries/StartupRepairEntry.tsx");
  await app.waitFor("id:startup-repair-installation");
  expect(app.shows("id:startup-retry")).toBe(false);
  expect(app.texts()).toContain("Repair automatically");
  await app.press("id:startup-repair-installation");
  await app.waitUntil(() => app.texts().includes("1"));
});
