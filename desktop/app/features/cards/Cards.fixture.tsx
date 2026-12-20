import { mount, signal, View } from "nsh";
import { CodeBlock } from "dev-ui";
import type {
  ArtifactCardV1,
  CardV1,
  DecisionPromptCardV1,
  InlineTextDiffCardV1,
  PermissionGateCardV1,
  PlanReviewCardV1,
} from "@rh/core/board/cards";
import { CardView } from "./CardView";

const decision: DecisionPromptCardV1 = {
  protocol: 1,
  kind: "repo-harness.question-card",
  component: "DecisionPrompt",
  question_id: "q-1",
  repository_id: "repo-a",
  issue: 4360,
  question: "Proceed with the page?",
  boundary: "ordinary",
  choices: [
    { id: "yes", label: "Yes" },
    { id: "no", label: "No" },
  ],
  answerable_by_card: true,
  status: "open",
  selected_choice_id: null,
};

const permission: PermissionGateCardV1 = {
  protocol: 1,
  kind: "repo-harness.permission-gate-card",
  component: "PermissionGate",
  request_id: "req-1",
  action: "Apply change?",
  resource: "repository worktree",
  reason: "A plan step needs the file write",
  details: [{ label: "file", value: "src/core/operator/pages.ts" }],
  status: "pending",
};

const plan: PlanReviewCardV1 = {
  protocol: 1,
  kind: "repo-harness.plan-review-card",
  component: "PlanReview",
  plan_id: "plan-1",
  title: "Page plan",
  summary: "Store and render one page",
  steps: [
    { id: "s1", title: "Store the page", detail: "Write the CSP shell" },
    { id: "s2", title: "Render the card", detail: "Use ArtifactCard" },
  ],
  status: "pending",
};

const diff: InlineTextDiffCardV1 = {
  protocol: 1,
  kind: "repo-harness.inline-text-diff-card",
  component: "InlineTextDiff",
  change_id: "change-1",
  path: "src/core/operator/pages.ts",
  hunks: [{
    header: "-1,1 +1,2",
    lines: [
      { kind: "remove", text: "Old line" },
      { kind: "add", text: "Added line" },
    ],
  }],
  additions: 1,
  deletions: 1,
};

const artifact: ArtifactCardV1 = {
  protocol: 1,
  kind: "repo-harness.artifact-card",
  component: "ArtifactCard",
  artifact_id: "demo",
  title: "Demo page",
  version: 1,
  media_type: "text/html",
  size_bytes: 120,
  sha256: "a".repeat(64),
  path: ".repo-harness/artifacts/demo/v0001.html",
};

const artifactIndex = signal(0);

mount(() => (
  <View testID="cards-root" class="gap-4 bg-background p-4">
    <CardView card={decision} />
    <CardView card={permission} />
    <CardView card={plan} />
    <CardView card={diff} />
    <CardView
      card={artifact}
      artifact={{
        versions: [{
          id: "1",
          label: "Version 1",
          detail: "120 bytes",
          summary: artifact.path,
          content: <CodeBlock code="<h1>Hello</h1>" language="html" />,
        }],
        index: artifactIndex(),
        onChange: (index) => artifactIndex.set(index),
      }}
    />
  </View>
));

export const sampleCards: readonly CardV1[] = [decision, permission, plan, diff, artifact];
