import type { FeatureNode, FeatureState, FeatureTreeV1 } from "@rh/core/operator/feature-tree-view";

const leaf = (id: string, name: string, state: FeatureState, more: Partial<FeatureNode> = {}): FeatureNode => ({
  id, name, story: null, scenarios: [], excludes: [], cancelled: null, replaces: [], evidence: [], state, released: state === "shipped" ? true : state === "cancelled" || state === "unknown" ? null : false, package: null, features: [], ...more,
});
const group = (id: string, name: string, features: readonly FeatureNode[]): FeatureNode => ({ ...leaf(id, name, "planned"), state: null, released: null, features });

/** Five levels on the right side, and every state. */
export const FEATURE_TREE: FeatureTreeV1 = {
  protocol: 1,
  kind: "operator_feature_tree",
  repository_id: "repo-a",
  collected_at: "2026-12-31T00:00:00.000Z",
  needs: [
    { id: "many-agents", name: "Lead many agents", journey: [], cancelled: null, replaces: [], features: [
      leaf("dispatch", "Give work to several agents", "shipped"),
      leaf("mail", "Agents send messages", "waiting"),
      leaf("advisor", "A resident advisor", "cancelled", { cancelled: { reason: "Nobody asked it.", source: null, disposition: null, removed_by: null, look_again: "a model answers in a second" } }),
    ] },
    { id: "safety", name: "Keep the limits", journey: [], cancelled: null, replaces: [], features: [leaf("guard", "Stop a deleted file", "shipped")] },
    { id: "see-direction", name: "See where the project goes", cancelled: null, replaces: [], journey: [
      { id:"find", step: "Find the wrong entry", features: ["maps"] },
      { id:"tell", step: "Tell the PM", features: ["pm-chat"] },
    ], features: [
      group("maps", "Maps", [
        group("modules", "Modules", [
          group("module", "One module", [leaf("callers", "Who uses it", "shipped"), leaf("tests", "Its tests", "doing")]),
          leaf("module-list", "The list", "shipped"),
        ]),
        leaf("layers", "Layers", "waiting"),
      ]),
      leaf("pm-chat", "Talk with the PM", "doing", {
        story: "The owner says what is wrong, and the PM corrects it.",
        scenarios: [{ id:"quote", name: "A press quotes", given: "the page is open", when: "the owner presses a box", then: "its title stands above the input" }],
        excludes: ["Releases"],
      }),
      leaf("notes", "Pin a note", "planned"),
    ] },
  ],
};
