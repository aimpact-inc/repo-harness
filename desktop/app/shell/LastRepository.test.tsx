import { expect, open, test } from "nsh/test";

const A = "repo_0000000000000001";
const B = "repo_0000000000000002";
const ORIGIN = "http://127.0.0.1:43210";
const registry = (...ids: string[]) => ({
  protocol: 1, kind: "operator_repositories",
  repositories: ids.map(repository_id => ({ repository_id, display_name: "same-name" })),
  stale_registrations: 0,
});

async function openFixture(read: () => { status?: number; body: ReturnType<typeof registry> | Record<string, never> }) {
  return open("../test-entries/LastRepositoryEntry.tsx", {
    platform: "macos", width: 800, height: 600,
    network: {
      [`${ORIGIN}/api/v1/repositories`]: read,
      [`${ORIGIN}/api/v1/dev-activity`]: { status: 500, body: {} },
    },
  });
}

test("every start opens Home, with the explicitly chosen project selected", async () => {
  const app = await openFixture(() => ({ body: registry(A, B) }));
  await app.press("id:start");
  await app.waitFor(`text:home:${A}:none`);
  await app.press("id:choose-b");
  await app.waitFor(`text:saved:${B}`);
  await app.press("id:start");
  await app.waitFor(`text:home:${B}:none`);
});

test("a removed last project never selects a different same-name project later", async () => {
  let available = registry(A, B);
  const app = await openFixture(() => ({ body: available }));
  await app.press("id:start");
  await app.waitFor(`text:home:${A}:none`);
  await app.press("id:choose-b");
  await app.waitFor(`text:saved:${B}`);
  available = registry(A);
  await app.press("id:start");
  await app.waitFor(`text:home:${A}:none`);
  expect(app.texts()).toContain(`saved:${B}`);
  available = registry(A, B);
  await app.press("id:refresh");
  await app.waitFor("text:registry settled");
  expect(app.texts()).toContain(`home:${A}:none`);
});

test("an explicit one-project choice is still saved when it was already selected", async () => {
  const app = await openFixture(() => ({ body: registry(A) }));
  await app.press("id:start");
  await app.waitFor(`text:home:${A}:none`);
  await app.press("id:choose-a");
  await app.waitFor(`text:saved:${A}`);
  await app.press("id:start");
  await app.waitFor("text:registry settled");
  expect(app.texts()).toContain(`home:${A}:none`);
});

test("failed registry reads may retry, but an explicit address wins", async () => {
  let refused = false;
  const app = await openFixture(() => refused ? { status: 503, body: {} } : { body: registry(A, B) });
  await app.press("id:start");
  await app.waitFor(`text:home:${A}:none`);
  await app.press("id:choose-b");
  await app.waitFor(`text:saved:${B}`);
  refused = true;
  await app.press("id:start");
  await app.waitFor("text:registry error");
  expect(app.texts()).toContain("home:none:none");
  refused = false;
  await app.press("id:refresh");
  await app.waitFor(`text:home:${B}:none`);
  refused = true;
  await app.press("id:start");
  await app.waitFor("text:registry error");
  await app.press("id:deep-link");
  refused = false;
  await app.press("id:refresh");
  await app.waitFor(`text:home:${A}:none`);
  expect(app.texts()).toContain(`saved:${B}`);
});

test("selecting a repository updates board and replay location items instead of staying pinned", async () => {
  const app = await openFixture(() => ({ body: registry(A, B) }));
  await app.press("id:start");
  await app.waitFor(`text:home:${A}:none`);
  await app.press("id:open-board-a");
  await app.waitFor(`text:item:${A}`);
  await app.press("id:select-b");
  await app.waitFor(`text:item:${B}`);
  await app.press("id:open-replay-a");
  await app.waitFor(`text:item:replay/${A}/1798800000000`);
  await app.press("id:select-b");
  await app.waitFor(`text:item:replay/${B}/1798800000000`);
});
