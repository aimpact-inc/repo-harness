import { decodeProjectPmSettingsRequest, type ProjectPmSettingsRequest, type ProjectPmSettingsView, type ProjectPmSettingsResult } from "../../../../src/core/board/pm-configuration";


export interface PmConfigurationPorts {
  readonly read: (registrationId: string) => Promise<ProjectPmSettingsView | null>;
  readonly apply: (registrationId: string, request: ProjectPmSettingsRequest) => Promise<{ readonly state: "ok"; readonly value: ProjectPmSettingsResult } | { readonly state: "refused" | "reload_required" | "unreachable" | "unreadable" }>;
}
export interface BrainDraft { readonly key: number; readonly harness: string; readonly model: string }
export interface PmConfigurationFormState {
  readonly project: string | null;
  readonly view: ProjectPmSettingsView | null;
  readonly rows: readonly BrainDraft[];
  readonly phase: "idle" | "loading" | "saving" | "unavailable" | "saved" | "not_confirmed";
}
const blank: PmConfigurationFormState = { project: null, view: null, rows: [], phase: "idle" };

export const pmDraftRequest = (state: PmConfigurationFormState): ProjectPmSettingsRequest | null =>
  state.view === null ? null : decodeProjectPmSettingsRequest({
    expected_revision: state.view.config_revision,
    brains: state.rows.map(({ harness, model }) => ({ harness, model })),
  });
const matches = (a: ProjectPmSettingsView, b: ProjectPmSettingsView) =>
  a.registration_id === b.registration_id && a.repository_id === b.repository_id && a.github === b.github
  && a.config_revision === b.config_revision && a.pm_config_revision === b.pm_config_revision
  && JSON.stringify(a.pm) === JSON.stringify(b.pm);
const quiet = (state: PmConfigurationFormState) => state.phase !== "saving" && state.phase !== "loading";
export function createPmConfigurationForm(ports: PmConfigurationPorts, publish: (state: PmConfigurationFormState) => void) {
  let state = blank;
  let generation = 0;
  let key = 0;
  const update = (next: PmConfigurationFormState) => { state = next; publish(next); };
  const rows = (view: ProjectPmSettingsView | null) => (view?.pm?.brains ?? []).map(brain => ({ key: ++key, ...brain }));
  const read = async (project: string) => {
    const observed = await ports.read(project).catch(() => null);
    return observed?.registration_id === project ? observed : null;
  };
  return {
    async load(project: string | null) {
      const own = ++generation;
      update({ ...blank, project, phase: project === null ? "idle" : "loading" });
      if (project === null) return;
      const view = await read(project);
      if (own !== generation) return;
      update({ project, view, rows: rows(view), phase: view === null ? "unavailable" : "idle" });
    },
    add() {
      if (!state.view || !quiet(state) || state.rows.length >= 32) return;
      update({ ...state, rows: [...state.rows, { key: ++key, harness: "", model: "" }], phase: "idle" });
    },
    edit(id: number, field: "harness" | "model", value: string) {
      if (!state.view || !quiet(state)) return;
      update({ ...state, rows: state.rows.map(row => row.key === id ? { ...row, [field]: value } : row), phase: "idle" });
    },
    move(id: number, step: -1 | 1) {
      if (!state.view || !quiet(state)) return;
      const i = state.rows.findIndex(row => row.key === id);
      const j = i + step;
      if (i < 0 || j < 0 || j >= state.rows.length) return;
      const next = [...state.rows];
      [next[i], next[j]] = [next[j]!, next[i]!];
      update({ ...state, rows: next, phase: "idle" });
    },
    remove(id: number) {
      if (!state.view || !quiet(state)) return;
      update({ ...state, rows: state.rows.filter(row => row.key !== id), phase: "idle" });
    },
    async save() {
      const project = state.project;
      const request = pmDraftRequest(state);
      if (!quiet(state) || project === null || request === null) return;
      const own = ++generation;
      update({ ...state, phase: "saving" });
      const receipt = await ports.apply(project, request).catch(() => ({ state: "unreachable" } as const));
      if (own !== generation) return;
      const view = await read(project);
      if (own !== generation) return;
      const confirmed = receipt.state === "ok" && view !== null && matches(receipt.value, view)
        && JSON.stringify(view.pm?.brains) === JSON.stringify(request.brains);
      // Always use the new server read. Never retry an uncertain write, and never
      // keep an old compare-and-write token after a refused/unreadable response.
      update({ project, view, rows: rows(view), phase: confirmed ? "saved" : "not_confirmed" });
    },
    dispose() { ++generation; },
  };
}
