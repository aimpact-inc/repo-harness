import { describe, expect, open, test } from "nsh/test";
import { translate } from "../../i18n";

describe("Architecture page", () => {
  test("the summary follows the chosen layer and says why a layer has no data", async () => {
    const app = await open("../../test-entries/Batch3CEntry.tsx", { width: 1440, height: 900 });
    await app.press("id:switch-arch");
    const noTests = translate("en", "architecture.layer.tests.no_daily_run");
    expect(app.texts()).not.toContain(noTests);
    await app.press("id:arch-layer-violations");
    expect(app.shows("id:arch-layer-summary-violations")).toBe(true);
    await app.press("id:arch-layer-tests");
    expect(app.shows("id:arch-layer-summary-violations")).toBe(false);
    expect(app.texts()).toContain(noTests);
    await app.press("id:arch-layer-pull_requests");
    expect(app.shows("id:arch-layer-summary-pull-requests")).toBe(true);
  });

  test("the history inspector follows the chosen node", async () => {
    const app = await open("../../test-entries/Batch3CEntry.tsx", { width: 1440, height: 900 });
    const node = "capability.core.operator";
    await app.press("id:switch-arch");
    await app.press("id:arch-tab-history");
    expect(app.texts()).toContain(node);
    await app.press("id:arch-canvas-surface", { position: { x: 5, y: 5 } });
    expect(app.texts()).not.toContain(node);
    await app.press(`id:arch-canvas-node-${node}`);
    expect(app.texts()).toContain(node);
  });
});
