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

  test("the map draws the sequence and the topology of the model", async () => {
    const app = await open("../../test-entries/Batch3CEntry.tsx", { width: 1440, height: 900 });
    await app.press("id:switch-arch");
    await app.press("id:arch-base-sequence");
    expect(app.shows("id:arch-flow-flow.dispatch")).toBe(true);

    await app.press("id:arch-base-topology");
    await app.press("id:arch-topology-base-process");
    // The model deploys both capabilities on the daemon, so each has a row in its box.
    const member = "id:arch-canvas-node-process.daemon/capability.core.board";
    expect(app.shows(member)).toBe(true);
    await app.press(member);
    expect(app.texts()).toContain(translate("en", "architecture.sequence.runsIn", { place: "rh-operator" }));

    await app.press("id:arch-topology-base-mount");
    expect(app.texts()).toContain(translate("en", "architecture.topology.none.mount"));
    await app.press("id:arch-topology-base-namespace");
    expect(app.shows("id:arch-canvas-node-namespace.store")).toBe(true);
  });

  test("the inspector keeps its text when the language changes after a base map switch", async () => {
    const app = await open("../../test-entries/Batch3CEntry.tsx", { width: 1440, height: 900 });
    await app.press("id:switch-arch");
    await app.waitFor(`text:${translate("en", "architecture.steward.light.unavailable")}`);
    await app.press("id:arch-base-topology");
    await app.press("id:switch-locale");
    expect(app.texts()).toContain(translate("zh", "architecture.steward.light.unavailable"));
    expect(app.texts()).toContain(translate("zh", "architecture.layer.changes.history_starts_today"));
  });

  test("the docs button runs an agent, then gives its branch to merge or the reason of a refusal", async () => {
    const app = await open("../../test-entries/Batch3CEntry.tsx", { width: 1440, height: 900 });
    await app.press("id:switch-arch");
    await app.press("id:arch-docs-run");
    await app.waitFor("id:arch-docs-run-documents");
    expect(app.shows("id:arch-docs-run-running")).toBe(false);
    expect(app.texts()).toContain("The model covers two modules.");
    expect(app.texts()).toContain("git merge rh/architecture-docs-0f8fad5b");
    await app.press("id:arch-docs-run-dismiss");
    expect(app.shows("id:arch-docs-run-documents")).toBe(false);

    await app.press("id:arch-docs-run");
    await app.waitFor("id:arch-docs-run-refused");
    expect(app.texts()).toContain(translate("en", "architecture.docsRun.refused.runtime"));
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
