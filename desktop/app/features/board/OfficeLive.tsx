import { cleanup, computed, effect, signal, Text, View } from "nsh";
import type { BoardAttentionV1 } from "@rh/core/board/attention";
import type { BoardV1 } from "@rh/core/board/board-contract";
import type { BoardParentsV1, BoardSeatsV1 } from "@rh/core/board/board-snapshot/parents";
import type { BbsHomeV1 } from "@rh/core/board/bbs";
import type { QuestionCardV1 } from "@rh/core/board/attention-inbox/ask-question";
import {
  boardHomeLocation,
  boardLocation,
  boardRoomLocation,
  type WorkspaceLocation,
} from "../../api/location";
import { ageWords, localTimeWords } from "../../api/reads";
import { t, type OperatorMessageKey } from "../../i18n";
import { Button, Icon, Spinner } from "../../ui";
import { fetchQuestions, answerQuestion } from "../questions/questions-api";
import { BOARD_CACHE_POLL_MS, type BoardReason, type BoardRepositoryOption } from "./board-api";
import { openOrchestrator, useConversation } from "../conversation/conversation-api";
import { addToDraft } from "../conversation/conversation-state";
import {
  officeBuildingView,
  officeDeskPlan,
  officeNextCheck,
  officeRoomAddress,
  officeRoomView,
  officeUnread,
  officeWaitInRoom,
  officeWaitParent,
  officeWaits,
  officeWaitsKnown,
  workerFamily,
  type OfficeReadPlan,
  type OfficeWait,
  type OfficeWaitFacts,
} from "./office-live";
import {
  createOfficeOverviewLoader,
  officeCard,
  officeRepositoryView,
  type OfficeRepositoryView,
} from "./office-model";
import { OfficeBuilding, OfficeRoomScene } from "./OfficeScenes";
import {
  OfficeSetupChecklist,
  officeSetupRows,
  officeToolingFails,
  type OfficeSetupReads,
  type OfficeSetupRow,
} from "./OfficeSetupChecklist";

const BOSS: Readonly<Record<string, OperatorMessageKey>> = {
  stick: "console.office.boss.text.stick",
  carrot: "console.office.boss.text.carrot",
  sweep: "console.office.boss.text.sweep",
  pace: "console.office.boss.text.pace",
};

function names(repositories: readonly BoardRepositoryOption[]): ReadonlyMap<string, string> {
  return new Map(repositories.map(repository => [repository.id, repository.label]));
}

const parentRoom = (repositoryId: string, parent: number): WorkspaceLocation =>
  boardLocation({ repository_id: repositoryId, parent, issue: null, layout: "office" });

function waitPlace(wait: OfficeWait, facts: OfficeWaitFacts): WorkspaceLocation {
  const parent = officeWaitParent(wait, facts);
  if (parent === undefined) return boardRoomLocation(wait.repositoryId);
  return parent === null ? boardRoomLocation(wait.repositoryId, "loose") : parentRoom(wait.repositoryId, parent);
}

const waitFacts = (view: OfficeRepositoryView): OfficeWaitFacts =>
  view.kind === "ready"
    ? { seats: view.seats, board: view.board?.state === "ok" ? view.board.board : null }
    : { seats: null, board: null };

function nextCheckWords(bbs: BbsHomeV1 | null, repositoryIds: readonly string[], now: number): string | null {
  const at = officeNextCheck(bbs, repositoryIds, now);
  return at === null ? null : localTimeWords(at, now);
}

/** The way back to the building, also from a room that cannot be read. */
export function OfficeBack(props: { readonly onBack: () => void }) {
  return (
    <Button size="sm" variant="ghost" class="self-start" testID="office-back" onPress={() => props.onBack()}>
      <Icon name="chevron-left" />
      {t("console.office.back")}
    </Button>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// The building: one floor per repository, lit where work runs.

export interface OfficeOverviewLiveProps {
  readonly repositories: readonly BoardRepositoryOption[];
  readonly origin: string | null;
  readonly refreshTick: number;
  readonly bbs: BbsHomeV1 | null;
  readonly setup: OfficeSetupReads;
  readonly onOpen: (next: WorkspaceLocation) => void;
  readonly initialViews?: ReadonlyMap<string, OfficeRepositoryView>;
}

export function OfficeOverviewLive(props: OfficeOverviewLiveProps) {
  const views = createOfficeOverviewLoader(
    () => props.origin,
    computed(() => props.repositories.map(repository => repository.id)),
    () => props.refreshTick,
    props.initialViews,
  );
  const waits = computed(() => (props.bbs === null ? [] : officeWaits(props.bbs, names(props.repositories))));
  const entries = computed(() => props.repositories.map(repository => {
    const view = officeRepositoryView(views(), repository.id);
    return { repository, view, card: view.kind === "ready" ? officeCard(view) : null };
  }));
  const building = computed(() => officeBuildingView({
    repositories: entries().map(entry => ({ id: entry.repository.id, name: entry.repository.label, view: entry.view })),
    waits: waits(),
    waitsKnown: officeWaitsKnown(props.bbs, props.repositories.map(repository => repository.id)),
    nextCheck: nextCheckWords(props.bbs, props.repositories.map(repository => repository.id), Date.now()),
    age: iso => ageWords(iso, Date.now()),
  }));
  const checklist = computed(() => officeSetupRows(props.setup, null, entries()));
  const noRoomLit = computed(() =>
    entries().every(entry => entry.view.kind !== "loading") && !entries().some(entry => entry.card?.lit === true));
  return (
    <View testID="board-office-overview" class="gap-5">
      <OfficeBuilding
        view={building()}
        onOpenRoom={id => {
          const address = officeRoomAddress(id);
          if (address === null) return;
          const { repositoryId, room } = address;
          props.onOpen(typeof room === "number"
            ? parentRoom(repositoryId, room)
            : boardRoomLocation(repositoryId, room === "loose" ? "loose" : undefined));
        }}
        onOpenWait={id => {
          const wait = waits().find(entry => entry.id === id);
          if (wait) props.onOpen(waitPlace(wait, waitFacts(officeRepositoryView(views(), wait.repositoryId))));
        }}
      />
      <If when={noRoomLit() || officeToolingFails(checklist())}>
        <OfficeSetupChecklist rows={checklist()} />
      </If>
    </View>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// One room: one parent of one repository.

export interface OfficeRoomLiveProps {
  readonly repositoryId: string;
  readonly repository: string;
  readonly repositories: readonly BoardRepositoryOption[];
  readonly parent: number | null;
  readonly parents: BoardParentsV1 | null;
  /** Null until the seats are read. */
  readonly seats: BoardSeatsV1 | null;
  readonly active: { readonly board: BoardV1; readonly attention: BoardAttentionV1 } | null;
  readonly reading: boolean;
  /** Why the parent's board was not read. The seats still show, without titles. */
  readonly problem: BoardReason | null;
  readonly bbs: BbsHomeV1 | null;
  readonly origin: string | null;
  readonly refreshTick: number;
  readonly setupRows: readonly OfficeSetupRow[];
  readonly showSetup: boolean;
  readonly onOpen: (next: WorkspaceLocation) => void;
  readonly onOpenConversation?: () => void;
  readonly initialQuestions?: readonly QuestionCardV1[];
}

/** Another room is another scene: an answer, a pick or a question of one repository never shows in the next one. */
export function OfficeRoomLive(props: OfficeRoomLiveProps) {
  return (
    <Each of={[`${props.repositoryId}:${props.parent ?? "loose"}`]} key={room => room}>
      {() => <OfficeRoom {...props} />}
    </Each>
  );
}

function OfficeRoom(props: OfficeRoomLiveProps) {
  const questions = signal<readonly QuestionCardV1[]>(props.initialQuestions ?? []);
  const reread = signal(0);
  const now = signal(Date.now());
  const plans = signal<ReadonlyMap<string, OfficeReadPlan>>(new Map());

  effect(() => {
    const origin = props.origin;
    const repositoryId = props.repositoryId;
    const _tick = props.refreshTick;
    const _again = reread();
    if (!origin || props.initialQuestions) return;
    const ctrl = new AbortController();
    const run = () => {
      void fetchQuestions(origin, repositoryId, ctrl.signal).then(read => {
        if (!ctrl.signal.aborted && read.ok) questions.set(read.data.questions);
      });
    };
    run();
    const timer = setInterval(run, BOARD_CACHE_POLL_MS);
    return () => {
      clearInterval(timer);
      ctrl.abort();
    };
  });

  effect(() => {
    const timer = setInterval(() => now.set(Date.now()), 15_000);
    return () => clearInterval(timer);
  });

  const waits = computed(() => (props.bbs === null
    ? []
    : officeWaits(props.bbs, names(props.repositories)).filter(wait => officeWaitInRoom(
      wait, props.repositoryId, props.parent, { seats: props.seats, board: props.active?.board ?? null }))));
  const view = computed(() => (props.seats === null ? null : officeRoomView({
    repository: props.repository,
    parent: props.parent,
    parents: props.parents,
    seats: props.seats!,
    active: props.active,
    questions: questions(),
    waits: waits(),
    waitsKnown: officeWaitsKnown(props.bbs, [props.repositoryId]),
    unread: officeUnread(props.bbs, props.repositoryId),
    plans: plans(),
    nextCheck: nextCheckWords(props.bbs, [props.repositoryId], now()),
    age: iso => ageWords(iso, now()),
  })));
  const back = () => props.onOpen(boardHomeLocation("office"));
  let live = true;
  cleanup(() => {
    live = false;
  });
  /** Reads the plan of the worker at one desk. The read needs a user action, so only a press on the desk starts it. */
  const readPlan = (deskId: string) => {
    const seat = props.seats?.seats.find(row => row.address === deskId);
    if (seat?.seat_status !== "observed" || seat.issue === null || props.onOpenConversation === undefined) return;
    const desk = { issue: seat.issue, family: workerFamily(seat.agent) };
    void useConversation(props.repositoryId, read => {
      const steps = read.state === "ok" ? officeDeskPlan(desk, read.conversation.workers) : null;
      if (!live) return;
      const next = new Map(plans());
      if (steps === null) next.delete(deskId);
      else next.set(deskId, { steps, at: new Date().toISOString() });
      plans.set(next);
    });
  };

  return (
    <View testID="board-office-room" class="gap-4">
      <If when={view()} else={
        <View class="gap-4">
          <OfficeBack onBack={back} />
          <Spinner label={t("console.office.reading")} />
        </View>
      }>
        {room => (
          <OfficeRoomScene
            view={room()}
            onBack={back}
            onOpenChat={props.onOpenConversation === undefined ? undefined : () => props.onOpenConversation?.()}
            onOpenPane={props.onOpenConversation === undefined ? undefined
              : () => openOrchestrator(props.repositoryId, props.repository)}
            onPickDesk={readPlan}
            onAnswer={async (deskId, choiceId) => {
              const question = room().desks.find(desk => desk.id === deskId)?.question;
              if (!question) return false;
              const answer = await answerQuestion(props.repositoryId, question.id, choiceId);
              reread.update(n => n + 1);
              return answer.state === "ok" && answer.value.card.selected_choice_id === choiceId;
            }}
            // A boss command is an ordinary message to the orchestrator: it goes into the conversation draft,
            // and nothing is sent until the owner presses Send there.
            onBoss={id => {
              const key = BOSS[id];
              const open = props.onOpenConversation;
              if (key === undefined || open === undefined || props.parent === null) return null;
              if (!addToDraft(props.repositoryId, t(key, { parent: props.parent }))) return t("console.office.boss.busy");
              open();
              return null;
            }}
            canBoss={id => BOSS[id] !== undefined && props.parent !== null && props.onOpenConversation !== undefined}
          />
        )}
      </If>
      <If when={props.reading && view() !== null}>
        <Spinner label={t("console.office.reading")} />
      </If>
      <If when={view() !== null ? props.problem : null}>{reason => (
        <Text testID="office-board-problem" class="text-sm text-muted-foreground">
          {t(`board.reason.${reason()}` as OperatorMessageKey)}
        </Text>
      )}</If>
      <If when={props.showSetup}>
        <OfficeSetupChecklist rows={props.setupRows} />
      </If>
    </View>
  );
}
