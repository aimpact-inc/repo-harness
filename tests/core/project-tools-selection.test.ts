import { expect, test } from "bun:test";
import { selectedProjectTools } from "../../desktop/app/features/tools/project-tools-api";

test("project declaration projection discards old origin or selection, even with a reused registration ID", () => {
  const a = { protocol: 1 as const, kind: "project_tool_declarations" as const, repository_id: "repo_a", claude_skill_folders: ["only-a"], claude_plugin_declarations: null, codex_plugin_declarations: null, claude_mcp: null, agent_skill_folders: null, codex_mcp: null, pi_skill_folders: null, pi_mcp: null, antigravity_mcp: null };
  const observation = { origin: "http://127.0.0.1:1234", data: a };
  expect(selectedProjectTools(observation, observation.origin, "repo_a")).toEqual(a);
  expect(selectedProjectTools(observation, observation.origin, "repo_b")).toBeNull();
  expect(selectedProjectTools(observation, "http://127.0.0.1:5678", "repo_a")).toBeNull();
  expect(selectedProjectTools(observation, null, "repo_a")).toBeNull();
  expect(selectedProjectTools(null, observation.origin, "repo_a")).toBeNull();
});
