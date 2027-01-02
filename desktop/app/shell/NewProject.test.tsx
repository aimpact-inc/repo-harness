import { expect, open, test } from "nsh/test";
import { localProjectPmId, projectPmConfigRevision } from "@rh/core/board/pm-configuration";
import { pmDefaultBrainRevision } from "@rh/core/operator/pm-default-brain";

const ID = "repo_1234567890abcdef", PATH = `/api/v1/repositories/${ID}/pm-configuration`, DEFAULTS = "/api/v1/pm-default-brain";
const claude = { harness: "claude", model: "claude-model" }, codex = { harness: "codex", model: "codex-model" };
const choices = [{ ...claude, preferred: true }, { ...codex, preferred: false }];
const localId = "local-" + "a".repeat(64);
const empty = { registration_id: ID, repository_id: localId, github: null, config_revision: `sha256:${"a".repeat(64)}`, pm_config_revision: null, pm: null };
const ok = (value: unknown) => ({ status: 200, body: JSON.stringify(value) });

async function dialog(input: { standing: typeof claude | null; lose?: () => boolean }) {
  const calls: { path: string; body: Record<string, any> }[] = [];
  const app = await open("../test-entries/NewProjectEntry.tsx", { width: 1000, height: 800, modules: { "repo-harness-native": {
    "OperatorHost.postWrite": (path: string, raw: string) => {
      const body = JSON.parse(raw);
      calls.push({ path, body });
      if (path === `${DEFAULTS}/read`) return ok({ revision: pmDefaultBrainRevision(input.standing), brain: input.standing, choices: body.discover_brains ? choices : [],
        runtimes: body.discover_brains ? choices.map(({ harness, model }) => ({ harness, installation: "installed", pm_connectable: true, seat_runtime: harness, seat_models: [model] })) : [] });
      if (path === `${DEFAULTS}/apply`) return ok({ revision: pmDefaultBrainRevision(body.brain), brain: body.brain, changed: true });
      if (path === `${PATH}/read`) { expect(body.local_only).toBe(true); return ok(empty); }
      expect(path).toBe(`${PATH}/apply`);
      if (input.lose?.()) return { status: 503, body: JSON.stringify({ error: { code: "write_unavailable", message: "x", next_action: "x" } }) };
      const pm = { kind: "local" as const, repository: null, repository_database_id: null, local_repository_id: localId, pm_id: localProjectPmId(localId), bot_id: null, brains: body.brains };
      return ok({ ...empty, pm, pm_config_revision: projectPmConfigRevision(pm), changed: true });
    },
  } } } as never);
  await app.press("id:open-new-project");
  await app.waitFor("id:pm-brain-claude");
  return { app, to: (path: string) => calls.filter((call) => call.path === path).map((call) => call.body) };
}

test("a new project starts with the PM of this computer, and one press creates it", async () => {
  const { app, to } = await dialog({ standing: codex });
  expect(app.accessibility("id:pm-brain-codex")?.selected).toBe(true);
  await app.press("id:new-project-create-local");
  await app.waitUntil(() => app.texts("id:opened-project").includes(ID));
  expect(to(`${PATH}/apply`).map((body) => body.brains)).toEqual([[codex]]);
  expect(app.shows("id:new-project-dialog")).toBe(false);
  expect(to(`${DEFAULTS}/apply`)).toEqual([]);
});

test("another PM is for this project only, and the first choice on a computer is kept for the next ones", async () => {
  for (const standing of [codex, null]) {
    const { app, to } = await dialog({ standing });
    await app.press("id:pm-brain-claude");
    await app.press("id:new-project-create-local");
    await app.waitUntil(() => app.texts("id:opened-project").includes(ID));
    expect(to(`${PATH}/apply`).map((body) => body.brains)).toEqual([[claude]]);
    await app.wait(20);
    expect(to(`${DEFAULTS}/apply`).map((body) => body.brain)).toEqual(standing === null ? [claude] : []);
  }
});

test("a choice that was not saved keeps the dialog, and the next press creates no second project", async () => {
  let lose = true;
  const { app, to } = await dialog({ standing: codex, lose: () => lose });
  await app.press("id:new-project-create-local");
  await app.waitFor("id:new-project-unsaved");
  expect(app.texts("id:opened-project")).toEqual([""]);
  lose = false;
  await app.press("id:new-project-create-local");
  await app.waitUntil(() => app.texts("id:opened-project").includes(ID));
  expect(to(`${PATH}/apply`)).toHaveLength(2);
});
