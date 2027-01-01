import { Text, View, type JSX } from "nsh";
import {
  DecisionPrompt,
  InlineTextDiff,
  PlanReview,
  PermissionGate,
  type Edit,
  type Option,
} from "dev-ui";
import { ArtifactCard, type ArtifactVersion } from "dev-ui/extended";
import type {
  ArtifactCardV1,
  CardV1,
  DecisionPromptCardV1,
  InlineTextDiffCardV1,
  PermissionGateCardV1,
  PlanReviewCardV1,
} from "@rh/core/board/cards";
import { t, type OperatorMessageKey } from "../../i18n";

export interface ArtifactCardViewState {
  readonly versions: readonly ArtifactVersion[];
  readonly index: number;
  readonly onChange: (index: number) => void;
}

export type CardViewProps =
  | { readonly card: Exclude<CardV1, ArtifactCardV1 | DecisionPromptCardV1> }
  | { readonly card: DecisionPromptCardV1; readonly onAnswer?: (choiceId: string) => void }
  | { readonly card: ArtifactCardV1; readonly artifact: ArtifactCardViewState };

function DecisionCard(props: {
  readonly card: DecisionPromptCardV1;
  readonly onAnswer?: (choiceId: string) => void;
}) {
  const { card, onAnswer } = props;
  if (card.status === "answered") {
    const selected = card.choices.find((choice) => choice.id === card.selected_choice_id);
    return (
      <View testID={`card-decision-${card.question_id}`} class="gap-1">
        <Text class="text-sm font-semibold text-foreground">{card.question}</Text>
        <Text testID={`card-decision-status-${card.question_id}`} class="text-sm text-muted-foreground">
          {selected ? t("questions.answer", { answer: selected.label }) : t("questions.answeredInPane")}
        </Text>
      </View>
    );
  }
  // The service owns the boundary rule; the card only shows whether a choice can answer.
  const live = card.answerable_by_card && onAnswer !== undefined;
  const choices: Option[] = card.choices.map((choice) => ({
    id: choice.id,
    label: choice.label,
    disabled: !live,
  }));
  return (
    <View testID={`card-decision-${card.question_id}`} class="gap-2">
      <DecisionPrompt
        questions={[{
          id: card.question_id,
          label: card.question,
          choices,
        }]}
        submit={t(live ? "questions.submit" : "pages.card.readOnly")}
        doneLabel={t("questions.sending")}
        onSubmit={(answers) => {
          const choiceId = answers[card.question_id];
          if (live && choiceId) onAnswer(choiceId);
        }}
      />
      <If when={card.issue !== null}>
        <Text class="text-xs text-muted-foreground">{`#${card.issue}`}</Text>
      </If>
      <If when={!card.answerable_by_card}>
        <Text class="text-sm text-muted-foreground">
          {t(card.delivery==="pm_inbox" ? "questions.ownerDecision" : card.boundary === "ordinary" ? "questions.answerInPane" : "questions.answerInOrchestratorPane", {
            id: card.question_id,
          })}
        </Text>
      </If>
    </View>
  );
}

function permissionStatusKey(status: PermissionGateCardV1["status"]): OperatorMessageKey {
  if (status === "approved") return "pages.card.permission.approved";
  if (status === "denied") return "pages.card.permission.denied";
  return "pages.card.permission.pending";
}

function PermissionCard(props: { readonly card: PermissionGateCardV1 }) {
  const detail = [
    props.card.resource,
    props.card.reason,
    ...props.card.details.map((item) => `${item.label}: ${item.value}`),
  ].join(" · ");
  return (
    <PermissionGate
      testID={`card-permission-${props.card.request_id}`}
      title={props.card.action}
      description={detail}
      approveLabel={t("pages.card.readOnly")}
      rejectLabel={t("pages.card.readOnly")}
      busy={false}
      onApprove={() => {}}
      onReject={() => {}}
      result={{ label: t(permissionStatusKey(props.card.status)), detail: props.card.request_id }}
    />
  );
}

function planStatusKey(status: PlanReviewCardV1["status"]): OperatorMessageKey {
  if (status === "approved") return "pages.card.plan.approved";
  if (status === "rejected") return "pages.card.plan.rejected";
  return "pages.card.plan.pending";
}

function PlanCard(props: { readonly card: PlanReviewCardV1 }) {
  return (
    <View testID={`card-plan-${props.card.plan_id}`} class="gap-2">
      <PlanReview
        title={props.card.title}
        items={props.card.steps.map((step) => ({
          id: step.id,
          title: step.title,
          detail: step.detail,
          done: props.card.status === "approved",
        }))}
        phase={props.card.status === "approved" ? "done" : "review"}
        note={`${props.card.summary} · ${t(planStatusKey(props.card.status))}`}
      />
    </View>
  );
}

function DiffCard(props: { readonly card: InlineTextDiffCardV1 }) {
  const edits: (Edit | string)[] = [
    `${props.card.path} (+${props.card.additions} -${props.card.deletions})`,
  ];
  props.card.hunks.forEach((hunk, index) => {
    const after = [
      `@@ ${hunk.header}`,
      ...hunk.lines.map((line) => {
        const prefix = line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " ";
        return `${prefix}${line.text}`;
      }),
    ].join("\n");
    edits.push({
      id: `${props.card.change_id}:${index}`,
      before: "",
      after,
      decision: "accept",
    });
  });
  return (
    <View testID={`card-diff-${props.card.change_id}`}>
      <InlineTextDiff
        edits={edits}
        acceptLabel={t("pages.card.readOnly")}
        rejectLabel={t("pages.card.readOnly")}
        onDecision={() => {}}
      />
    </View>
  );
}

function ArtifactBranch(props: { readonly card: ArtifactCardV1; readonly artifact: ArtifactCardViewState }) {
  return (
    <View testID={`card-artifact-${props.card.artifact_id}`}>
      <ArtifactCard
        name={props.card.title}
        kind={t("pages.card.kindHtml")}
        versions={props.artifact.versions}
        index={props.artifact.index}
        onChange={props.artifact.onChange}
        labels={{
          previous: t("pages.card.previous"),
          next: t("pages.card.next"),
        }}
      />
    </View>
  );
}

/**
 * Render one rh card data record with nsh-dev-ui. The Desktop supplies data only:
 * a DecisionPrompt takes a choice only for an open question that a card can answer,
 * InlineTextDiff edits are read-only, PermissionGate has no decision controls, and
 * page HTML stays in the CSP shell.
 */
export function CardView(props: CardViewProps): JSX.Element {
  const card = props.card;
  switch (card.component) {
    case "DecisionPrompt":
      return <DecisionCard card={card} onAnswer={(props as { readonly onAnswer?: (choiceId: string) => void }).onAnswer} />;
    case "PermissionGate":
      return <PermissionCard card={card} />;
    case "PlanReview":
      return <PlanCard card={card} />;
    case "InlineTextDiff":
      return <DiffCard card={card} />;
    case "ArtifactCard":
      return (
        // The Pages workspace gives another page to the same card, so this branch reads the card again.
        <ArtifactBranch
          card={props.card as ArtifactCardV1}
          artifact={(props as { readonly artifact: ArtifactCardViewState }).artifact}
        />
      );
  }
  return <View />;
}
