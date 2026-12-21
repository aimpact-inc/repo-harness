import { computed, effect, signal, View } from "nsh";
import type { BoardAttentionV1 } from "@rh/core/board/attention";
import type { BoardV1 } from "@rh/core/board/board-contract";
import type { BoardSeatsV1 } from "@rh/core/board/board-snapshot/parents";
import type { BbsHomeV1 } from "@rh/core/board/bbs";
import type { QuestionCardV1 } from "@rh/core/board/attention-inbox/ask-question";
import type { AdvisorBossCommand } from "@rh/core/board/seats-dispatch/advisor-boss-commands";
import {
  boardHomeLocation,
  boardLocation,
  boardRoomLocation,
  type WorkspaceLocation,
} from "../../api/location";
import { ageWords } from "../../api/reads";
import { t, type OperatorMessageKey } from "../../i18n";
import { Alert, AlertDescription, AlertTitle, Button, Icon, Spinner } from "../../ui";
import { fetchQuestions, answerQuestion } from "../questions/questions-api";
import { BOARD_CACHE_POLL_MS, type BoardRepositoryOption } from "./board-api";
import { createBossCommands, type BossCommandWriter, type BossNotice } from "./office-boss";
import {
  officeBuildingView,
  officeNextCheck,
  officeRoomAddress,
  officeRoomView,
  officeWaits,
  officeWaitsKnown,
  type OfficeWait,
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

const BOSS: Readonly<Record<string, AdvisorBossCommand>> = { stick: "rage", carrot: "carrot", sweep: "mine", pace: "valve" };

function clock(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime())
    ? iso
    : `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

function names(repositories: readonly BoardRepositoryOption[]): ReadonlyMap<string, string> {
  return new Map(repositories.map(repository => [repository.id, repository.label]));
}

function waitPlace(wait: OfficeWait): WorkspaceLocation {
  return wait.parent === null
    ? boardRoomLocation(wait.repositoryId)
    : boardLocation({ repository_id: wait.repositoryId, parent: wait.parent, issue: null, layout: "office" });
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
          if (address) {
            props.onOpen(boardLocation({ repository_id: address.repositoryId, parent: address.parent, issue: null, layout: "office" }));
          }
        }}
        onOpenWait={id => {
          const wait = waits().find(entry => entry.id === id);
          if (wait) props.onOpen(waitPlace(wait));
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
  readonly parentTitle: string | null;
  /** Null until the seats are read. */
  readonly seats: BoardSeatsV1 | null;
  readonly active: { readonly board: BoardV1; readonly attention: BoardAttentionV1 } | null;
  readonly reading: boolean;
  readonly bbs: BbsHomeV1 | null;
  readonly origin: string | null;
  readonly refreshTick: number;
  readonly setupRows: readonly OfficeSetupRow[];
  readonly showSetup: boolean;
  readonly onOpen: (next: WorkspaceLocation) => void;
  readonly onOpenConversation?: () => void;
  readonly writeBoss?: BossCommandWriter;
  readonly initialQuestions?: readonly QuestionCardV1[];
}

function bossNoticeText(notice: Exclude<BossNotice, { readonly state: "reload_required" }>, left: number): string {
  if (notice.state !== "refused") return t(`board.office.boss.notice.${notice.state}` as OperatorMessageKey);
  const { code, message, next_action: next } = notice.error;
  if (code === "boss_cooldown") {
    const seconds = Math.ceil(left / 1000);
    return t("board.office.boss.notice.boss_cooldown", {
      left: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`,
    });
  }
  if (code === "advisor_turn_running" || code === "advisor_turn_unknown" || code === "repository_read_only") {
    return t(`board.office.boss.notice.${code}` as OperatorMessageKey);
  }
  return `${message} ${next}`.trim();
}

export function OfficeRoomLive(props: OfficeRoomLiveProps) {
  const questions = signal<readonly QuestionCardV1[]>(props.initialQuestions ?? []);
  const reread = signal(0);
  const now = signal(Date.now());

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

  const boss = createBossCommands(() => props.repositoryId, () => props.parent, props.writeBoss);
  const waits = computed(() => (props.bbs === null
    ? []
    : officeWaits(props.bbs, names(props.repositories)).filter(wait =>
      wait.repositoryId === props.repositoryId && wait.parent === props.parent)));
  const view = computed(() => (props.seats === null ? null : officeRoomView({
    repository: props.repository,
    parent: props.parent,
    parentTitle: props.parentTitle,
    seats: props.seats!,
    active: props.active,
    questions: questions(),
    waits: waits(),
    waitsKnown: officeWaitsKnown(props.bbs, [props.repositoryId]),
    nextCheck: officeNextCheck(props.bbs, props.repositoryId),
    age: iso => ageWords(iso, now()),
    clock,
  })));
  const back = () => props.onOpen(boardHomeLocation("office"));

  return (
    <View testID="board-office-room" class="gap-4">
      <If when={view()} else={
        <View class="gap-4">
          <Button size="sm" variant="ghost" class="self-start" onPress={back}>
            <Icon name="chevron-left" />
            {t("console.office.back")}
          </Button>
          <Spinner label={t("console.office.reading")} />
        </View>
      }>
        {room => (
          <OfficeRoomScene
            view={room()}
            onBack={back}
            onOpenChat={props.onOpenConversation === undefined ? undefined : () => props.onOpenConversation?.()}
            onOpenPane={props.onOpenConversation === undefined ? undefined : () => props.onOpenConversation?.()}
            onAnswer={async (deskId, choiceId) => {
              const question = room().desks.find(desk => desk.id === deskId)?.question;
              if (!question) return false;
              const answer = await answerQuestion(props.repositoryId, question.id, choiceId);
              reread.update(n => n + 1);
              return answer.state === "ok" && answer.value.card.selected_choice_id === choiceId;
            }}
            onBoss={id => {
              const command = BOSS[id];
              if (command) boss.send(command);
            }}
            canBoss={id => {
              const command = BOSS[id];
              return command !== undefined && props.parent !== null && !boss.sending()
                && (boss.cooldowns()[command] ?? 0) <= now();
            }}
          />
        )}
      </If>
      <If when={props.reading && view() !== null}>
        <Spinner label={t("console.office.reading")} />
      </If>
      <If when={boss.notice()}>
        {notice => (
          <If
            when={notice().state === "reload_required"}
            else={
              <Alert variant="warning" live>
                <AlertTitle>
                  {bossNoticeText(
                    notice() as Exclude<BossNotice, { readonly state: "reload_required" }>,
                    Math.max((boss.cooldowns()[notice().command] ?? 0) - now(), 0),
                  )}
                </AlertTitle>
              </Alert>
            }
          >
            <Alert variant="warning" live>
              <AlertTitle>{t("write.reload.title")}</AlertTitle>
              <AlertDescription>{t("write.reload.body")}</AlertDescription>
            </Alert>
          </If>
        )}
      </If>
      <If when={props.showSetup}>
        <OfficeSetupChecklist rows={props.setupRows} />
      </If>
    </View>
  );
}
