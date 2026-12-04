import { computed, effect, reduceMotion, signal, Text, token, View, type Accessor } from "nsh";
import { Button, Dialog } from "nsh/base";
import {
  boardHomeLocation,
  boardLocation,
  boardRoomLocation,
  type BoardPlace,
  type WorkspaceLocation,
} from "../../api/location";
import { ageWords } from "../../api/reads";
import type { OperatorWriteFailure } from "../../api/write-result";
import {
  ADVISOR_BOSS_COMMAND_TABLE,
  ADVISOR_BOSS_COMMANDS,
  advisorBossCommandText,
  type AdvisorBossCommand,
} from "../../contracts/src/core/board/advisor-boss-commands";
import { advisorTurnState } from "../../contracts/src/core/board/advisor-turn-state";
import {
  DESK_STATES,
  ISSUE_FLOW_LIVE_WORKER_LIMIT,
  ISSUE_FLOW_WORKER_LIMIT,
  type DeskState,
} from "../../contracts/src/core/board/desk";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_DISPLAY, FONT_MONO } from "../../theme/fonts";
import {
  CopyButton,
  Icon,
  RhBadge,
  RhButton,
  RhCard,
  RhErrorBanner,
  RhKeyValue,
  RhSectionHeader,
  RhStatusDot,
  type SemanticTone,
} from "../../ui";
import { OfficeAdvisorDialog, type AdvisorMessageWriter, type AdvisorTranscriptRead, type AdvisorTranscriptReader } from "./OfficeAdvisorDialog";
import { OfficeSetupChecklist, officeSetupRows, officeToolingFails, type OfficeSetupReads } from "./OfficeSetupChecklist";
import { BossIconCanvas, PixelSceneCanvas } from "./PixelSceneCanvas";
import type { BoardRepositoryOption } from "./board-api";
import { createBossCommands, type BossCommandWriter, type BossCommands, type BossNotice } from "./office-boss";
import {
  createOfficeOverviewLoader,
  officeCard,
  officeCardRank,
  officeLit,
  officeRepositoryView,
  officeTotals,
  type OfficeCard,
  type OfficeDesk,
  type OfficeFeedEvent,
  type OfficeLead,
  type OfficeRepositoryView,
  type OfficeRoom,
  type OfficeTotals,
} from "./office-model";
import {
  agentPortrait,
  bossPortrait,
  composeMiniRoom,
  composeRoom,
  deskOutfit,
  deskVignette,
  queueOutfit,
  sceneEffect,
  stageOutfit,
  type ScenePath,
  type SceneRoom,
  type SceneTone,
} from "./office-scene";
import { sceneAgent, type BossPose } from "./office-sprites";

const OVERVIEW_FRAME_MS = 400;
const FRAME_MS = 250;
const ROOM_SCALE = 2;

const stateName = (state: DeskState) => t(`board.office.state.${state}` as OperatorMessageKey);

function useOfficeClock(frameMs: number): {
  readonly frame: Accessor<number>;
  readonly now: Accessor<number>;
  readonly still: Accessor<boolean>;
} {
  const tick = signal({ frame: 0, now: Date.now() });
  const still = () => reduceMotion();

  effect(() => {
    const timer = setInterval(() => {
      tick.set({
        frame: still() ? 0 : tick().frame + 1,
        now: Date.now(),
      });
    }, frameMs);
    return () => clearInterval(timer);
  });

  return {
    frame: () => (still() ? 0 : tick().frame),
    now: () => tick().now,
    still,
  };
}

const clockText = (milliseconds: number): string => {
  const seconds = Math.ceil(milliseconds / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

function agentName(agent: string | null): string {
  if (agent === null) return t("board.office.agent.unknown");
  if (agent === "claude-code") return "Claude Code";
  if (agent === "codex") return "Codex";
  if (agent === "antigravity") return "Antigravity";
  return agent;
}

function deskNumber(desk: OfficeDesk): string {
  if (desk.queued !== null) return t("board.office.desk.pr", { number: desk.queued });
  if (desk.issue !== null) return t("board.office.desk.issue", { number: desk.issue });
  if (desk.pr !== null) return t("board.office.desk.pr", { number: desk.pr });
  return t("board.office.desk.seat", { address: desk.address });
}

const deskKey = (desk: OfficeDesk): string =>
  desk.queued !== null ? `queue:${desk.queued}` : `desk:${desk.address}`;

const deskStateName = (desk: OfficeDesk) =>
  desk.state === "acceptance_queue" ? t("board.office.desk.away") : stateName(desk.state);

function LegendDialog(props: { readonly open: boolean; readonly onClose: () => void }) {
  return (
    <Dialog
      open={props.open}
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
      accessibilityLabel={t("board.office.legend.title")}
      animation="fade"
      backdropClass="bg-contrast/40 items-center justify-center p-4"
      class="w-full max-w-2xl rounded-xl border border-border bg-card shadow-lg flex-col overflow-hidden"
    >
      <View testID="office-legend-dialog" class="flex-col max-h-full" style={{ maxHeight: 620 }}>
        <View class="px-5 py-4 border-b border-border flex-row items-center justify-between gap-3">
          <Text class="text-[16px] font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
            {t("board.office.legend.title")}
          </Text>
          <Button
            testID="office-legend-close"
            accessibilityLabel={t("board.office.legend.close")}
            onPress={props.onClose}
            class="w-7 h-7 rounded-sm items-center justify-center hover:bg-fill-hover"
          >
            <Icon name="x" size={15} color={token("muted-foreground")} />
          </Button>
        </View>
        <View class="p-5 flex-row flex-wrap gap-3">
          {DESK_STATES.map((state) => {
            const vignette = deskVignette(state, sceneAgent("claude-code"), 0);
            return (
              <RhCard class="w-48 p-3 gap-1.5 bg-recessed">
                <PixelSceneCanvas
                  width={vignette.width}
                  height={vignette.height}
                  displayWidth={160}
                  displayHeight={92}
                  paths={() => vignette.paths}
                />
                <Text class="text-[13px] font-semibold text-strong">{stateName(state)}</Text>
                <Text class="text-[11px] text-muted-foreground">
                  {t(`board.office.state.${state}.rule` as OperatorMessageKey)}
                </Text>
              </RhCard>
            );
          })}
        </View>
      </View>
    </Dialog>
  );
}

const SCENE_TONE_COLOR: Readonly<Record<SceneTone, string>> = {
  info: "text-info-text",
  danger: "text-danger-text",
  warn: "text-warning-text",
  ok: "text-success-text",
  subtle: "text-muted-foreground",
};

const STAT_TONE: Readonly<Record<"info" | "warn" | "danger" | "accent" | "subtle" | "ok", SemanticTone>> = {
  info: "info",
  warn: "warning",
  danger: "danger",
  accent: "accent",
  subtle: "neutral",
  ok: "ok",
};

function OfficeStats(props: { readonly totals: OfficeTotals }) {
  const entries = () => [
    { key: "rooms", tone: "neutral" as const, label: t("board.office.total.rooms", { count: props.totals.rooms }) },
    { key: "workers", tone: "info" as const, label: t("board.office.total.workers", { count: props.totals.workers }) },
    { key: "queue", tone: "warning" as const, label: t("board.office.total.queue", { count: props.totals.queue }) },
    { key: "ci", tone: "danger" as const, label: t("board.office.total.ci", { count: props.totals.ci_failures }) },
    { key: "needs-you", tone: "accent" as const, label: t("board.office.total.needsYou", { count: props.totals.needs_you }) },
    ...(props.totals.unread > 0
      ? [{ key: "unread", tone: "neutral" as const, label: t("board.office.total.unread", { count: props.totals.unread }) }]
      : []),
  ];

  return (
    <View class="flex-row flex-wrap items-center gap-1.5">
      <Each of={entries()} key={(e) => e.key}>
        {(entry) => <RhBadge tone={entry().tone} mono label={entry().label} />}
      </Each>
    </View>
  );
}

function cardChips(
  { room, lit, board }: OfficeCard,
): readonly (readonly [string, SemanticTone, string])[] {
  if (!lit) return [["idle", "neutral", t("board.office.idle")]];
  const workers = room.desks.length;
  const seats = ["workers", "neutral", t("board.office.card.workers", { count: workers })] as const;
  if (board.status === "not_read") return [seats, ["not-read", "neutral", t("board.office.card.notRead")]];
  if (board.status === "unavailable") {
    return [seats, ["unavailable", "warning", t("board.office.card.boardUnavailable", { reason: board.reason })]];
  }
  if (board.status !== "observed") return [seats];
  const busy = room.busy_workers;
  const full = busy >= room.limit || room.live_workers >= ISSUE_FLOW_LIVE_WORKER_LIMIT;
  const queue = room.queue.length;
  const stalled = room.desks.filter((d) => d.state === "no_claim_status").length;
  return [
    ...(board.needs_you > 0
      ? [["needs-you", "accent", t("board.office.card.needsYou", { count: board.needs_you })] as const]
      : []),
    room.plan.status === "none"
      ? (["workers", "neutral", t("board.office.meter.noPlan", { count: workers })] as const)
      : ([
          "workers",
          full ? "warning" : "neutral",
          t(full ? "board.office.card.full" : "board.office.card.limit", {
            count: busy,
            limit: room.limit,
          }),
        ] as const),
    ...(queue > 0 ? [["queue", "warning", t("board.office.card.queue", { count: queue })] as const] : []),
    ...(board.ci_failures > 0
      ? [["ci", "danger", t("board.office.card.ci", { count: board.ci_failures })] as const]
      : []),
    ...(stalled > 0
      ? [["stalled", "warning", t("board.office.card.stalled", { count: stalled })] as const]
      : []),
  ];
}

function MiniRoom(props: { readonly card: OfficeCard; readonly frame: number }) {
  const idle = () => !props.card.lit;
  const shown = () => (idle() ? 0 : props.frame);
  return (
    <View class="self-center rounded-md overflow-hidden border-2 border-border">
      <PixelSceneCanvas
        width={112}
        height={72}
        displayWidth={224}
        displayHeight={144}
        night={idle}
        paths={() => {
          const { room, board } = props.card;
          const observed = board.status === "observed";
          return composeMiniRoom(
            {
              orchestrator: room.orchestrator === null ? null : sceneAgent(room.orchestrator.agent),
              advisor: room.advisor === null ? null : sceneAgent(room.advisor.agent),
              plan: room.plan.status === "observed",
              needsYou: observed && board.needs_you > 0,
              desks: room.desks.map((d) => ({ agent: sceneAgent(d.agent), state: d.state })),
              limit: observed ? room.limit : null,
              queue: room.queue.length,
              idle: idle(),
            },
            { frame: shown(), night: idle() },
          );
        }}
      />
    </View>
  );
}

function RepositoryCard(props: {
  readonly repository: BoardRepositoryOption;
  readonly view: OfficeRepositoryView;
  readonly card: OfficeCard | null;
  readonly frame: number;
  readonly now: number;
  readonly onOpen: (next: WorkspaceLocation) => void;
}) {
  return (
    <If
      when={props.view.kind === "ready" && props.card !== null}
      else={
        <RhCard testID={`office-card-${props.repository.id}`} class="w-64 p-3 gap-2.5">
          <View class="w-[224px] h-[144px] self-center rounded-md bg-recessed border border-hairline" />
          <View class="flex-row items-baseline gap-2">
            <Text class="text-[14px] font-semibold text-strong" style={{ fontFamily: FONT_MONO }}>
              {props.repository.label}
            </Text>
            <If when={props.view.kind === "loading"}>
              <Text class="text-[12px] text-muted-foreground">{t("board.office.card.loading")}</Text>
            </If>
          </View>
          <If when={props.view.kind === "failed"}>
            <Text class="text-[12px] text-danger-text">
              {t(
                `board.reason.${(props.view as Extract<OfficeRepositoryView, { kind: "failed" }>).reason}` as OperatorMessageKey,
              )}
            </Text>
          </If>
        </RhCard>
      }
    >
      {() => {
        const c = () => props.card!;
        const parentLabel = () => {
          const { parents, lit, parent } = c();
          if (parents.kind === "loading") return t("board.parents.loading.title");
          if (parents.kind === "failed") return t("board.parents.failed.title");
          if (!lit) return t("board.office.noParent");
          return parent === null
            ? t("board.office.parent.none")
            : t("board.office.parent", { number: parent });
        };
        const waiting = () => {
          const b = c().board;
          return b.status === "observed" && b.needs_you > 0;
        };
        const chips = () => cardChips(c());

        return (
          <Button
            testID={`office-card-${props.repository.id}`}
            onPress={() => props.onOpen(boardRoomLocation(props.repository.id))}
            class={`w-64 rounded-xl border bg-card p-3 gap-2.5 hover:border-primary ${
              waiting() ? "border-2 border-primary" : "border-border"
            }`}
          >
            <MiniRoom card={c()} frame={props.frame} />
            <View class="flex-row flex-wrap items-baseline gap-2">
              <Text class="text-[14px] font-semibold text-strong" style={{ fontFamily: FONT_MONO }}>
                {props.repository.label}
              </Text>
              <Text class="text-[12px] text-muted-foreground">{parentLabel()}</Text>
              <If when={c().board.status === "observed"}>
                <Text class="text-[11px] text-muted-foreground">
                  {ageWords(
                    (c().board as Extract<OfficeCard["board"], { status: "observed" }>).observed_at,
                    props.now,
                  )}
                </Text>
              </If>
            </View>
            <If when={c().parents.kind === "failed"}>
              <Text class="text-[12px] text-danger-text">
                {t(
                  `board.reason.${(c().parents as Extract<OfficeCard["parents"], { kind: "failed" }>).reason}` as OperatorMessageKey,
                )}
              </Text>
            </If>
            <View class="flex-row flex-wrap gap-1">
              <Each of={chips()} key={([k]) => k}>
                {(chip) => <RhBadge tone={chip()[1]} mono label={chip()[2]} />}
              </Each>
            </View>
          </Button>
        );
      }}
    </If>
  );
}

export interface BoardOfficeOverviewProps {
  readonly repositories: readonly BoardRepositoryOption[];
  readonly origin: string | null;
  readonly refreshTick: number;
  readonly setup: OfficeSetupReads;
  readonly onOpen: (next: WorkspaceLocation) => void;
  readonly initialViews?: ReadonlyMap<string, OfficeRepositoryView>;
}

export function BoardOfficeOverview(props: BoardOfficeOverviewProps) {
  const legendOpen = signal(false);
  const { frame, now } = useOfficeClock(OVERVIEW_FRAME_MS);
  const repoIds = computed(() => props.repositories.map((r) => r.id));
  const views = createOfficeOverviewLoader(
    () => props.origin,
    repoIds,
    () => props.refreshTick,
    props.initialViews,
  );

  const rooms = computed(() =>
    props.repositories.map((repository) => {
      const view = officeRepositoryView(views(), repository.id);
      return {
        repository,
        view,
        card: view.kind === "ready" ? officeCard(view) : null,
      };
    }),
  );
  const ordered = computed(() =>
    [...rooms()].sort((a, b) => officeCardRank(a.card) - officeCardRank(b.card)),
  );
  const totals = computed(() => officeTotals(rooms().map((r) => r.card)));
  const checklist = computed(() => officeSetupRows(props.setup, null, rooms()));
  const noRoomLit = computed(
    () =>
      rooms().every((r) => r.view.kind !== "loading") &&
      !rooms().some((r) => r.card?.lit === true),
  );

  return (
    <View testID="board-office-overview" class="gap-5">
      <View class="flex-row flex-wrap items-center justify-between gap-3">
        <View class="flex-row items-center gap-3">
          <View class="rounded-lg border-2 border-primary bg-rh-accent-tint p-1.5">
            <PixelSceneCanvas
              width={16}
              height={22}
              displayWidth={32}
              displayHeight={44}
              paths={() => bossPortrait("calm", frame() % 12 === 0 ? 1 : 0)}
            />
          </View>
          <View class="gap-1">
            <Text class="text-[16px] font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
              {t("board.office.layout.office")}
            </Text>
            <If when={props.repositories.length > 0}>
              <OfficeStats totals={totals()} />
            </If>
          </View>
        </View>

        <RhButton
          testID="office-legend-open"
          size="sm"
          variant="outline"
          label={t("board.office.legend.open")}
          onPress={() => legendOpen.set(true)}
        />
      </View>

      <If when={props.repositories.length > 0}>
        <View class="flex-row flex-wrap gap-4">
          <Each of={ordered()} key={(entry) => entry.repository.id}>
            {(entry) => (
              <RepositoryCard
                repository={entry().repository}
                view={entry().view}
                card={entry().card}
                frame={frame()}
                now={now()}
                onOpen={props.onOpen}
              />
            )}
          </Each>
        </View>
      </If>

      <If when={noRoomLit() || officeToolingFails(checklist())}>
        <OfficeSetupChecklist rows={checklist()} />
      </If>

      <If when={legendOpen()}>
        <LegendDialog open={legendOpen()} onClose={() => legendOpen.set(false)} />
      </If>
    </View>
  );
}

const BOSS_SPRITE: Readonly<Record<AdvisorBossCommand, BossPose>> = {
  rage: "stick",
  carrot: "happy",
  mine: "inspect",
  valve: "valve",
};
const cooldownMinutes = (cmd: AdvisorBossCommand) =>
  ADVISOR_BOSS_COMMAND_TABLE[cmd].cooldown_seconds / 60;

function BossConfirmDialog(props: {
  readonly command: AdvisorBossCommand | null;
  readonly parent: number | null;
  readonly frame: number;
  readonly onCancel: () => void;
  readonly onConfirm: (cmd: AdvisorBossCommand) => void;
}) {
  return (
    <Dialog
      open={props.command !== null && props.parent !== null}
      role="alertdialog"
      onOpenChange={(e) => {
        if (!e.open) props.onCancel();
      }}
      accessibilityLabel={
        props.command ? t(`board.office.boss.${props.command}.full`) : t("board.office.boss.cancel")
      }
      animation="fade"
      backdropClass="bg-contrast/45 items-center justify-center p-4"
      class="w-full max-w-lg rounded-xl border border-border bg-card shadow-lg flex-col p-5 gap-4"
    >
      <If when={props.command !== null && props.parent !== null}>
        {() => {
          const cmd = () => props.command!;
          const p = () => props.parent!;
          const others = () =>
            ADVISOR_BOSS_COMMANDS.filter((e) => e !== cmd())
              .map((e) => t(`board.office.boss.${e}`))
              .join(t("board.office.boss.separator"));
          const rows = () => [
            [t("board.office.boss.row.reply"), t(`board.office.boss.${cmd()}.reply`)],
            [t("board.office.boss.row.not"), t(`board.office.boss.${cmd()}.not`)],
            [t("board.office.boss.row.cooldown"), t("board.office.boss.cooldown", { minutes: cooldownMinutes(cmd()) })],
            [t("board.office.boss.row.lock"), t("board.office.boss.lock", { others: others() })],
            [t("board.office.boss.row.scope"), t("board.office.boss.scope", { parent: p() })],
          ] as const;

          return (
            <View testID={`boss-confirm-${cmd()}`} class="gap-4">
              <View class="flex-row items-center gap-3">
                <PixelSceneCanvas
                  width={16}
                  height={22}
                  displayWidth={42}
                  displayHeight={58}
                  paths={() => bossPortrait(BOSS_SPRITE[cmd()], props.frame >> 1)}
                />
                <Text class="text-[16px] font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
                  {t(`board.office.boss.${cmd()}.full`)}
                </Text>
              </View>
              <Text class="text-[13px] text-foreground" style={{ fontFamily: FONT_MONO }}>
                {advisorBossCommandText(cmd(), p())}
              </Text>
              <View class="gap-1.5 rounded-lg border border-hairline bg-recessed p-3">
                <Each of={rows()} key={([term]) => term}>
                  {(row) => <RhKeyValue label={row()[0]} value={row()[1]} />}
                </Each>
              </View>
              <View class="flex-row items-center justify-end gap-2">
                <RhButton
                  testID="boss-confirm-cancel"
                  size="sm"
                  variant="outline"
                  label={t("board.office.boss.cancel")}
                  onPress={props.onCancel}
                />
                <RhButton
                  testID="boss-confirm-send"
                  size="sm"
                  variant="primary"
                  label={t(`board.office.boss.${cmd()}.ok`)}
                  onPress={() => props.onConfirm(cmd())}
                />
              </View>
            </View>
          );
        }}
      </If>
    </Dialog>
  );
}

function bossNoticeText(
  notice: Exclude<BossNotice, { readonly state: "reload_required" }>,
  cooldownLeft: number,
): string {
  if (notice.state !== "refused") {
    return t(`board.office.boss.notice.${notice.state}` as OperatorMessageKey);
  }
  const { code, message, next_action: next } = notice.error;
  if (code === "boss_cooldown") {
    return t("board.office.boss.notice.boss_cooldown", { left: clockText(cooldownLeft) });
  }
  if (
    code === "advisor_turn_running" ||
    code === "advisor_turn_unknown" ||
    code === "repository_read_only"
  ) {
    return t(`board.office.boss.notice.${code}` as OperatorMessageKey);
  }
  return `${message} ${next}`.trim();
}

function SeatMeter(props: { readonly room: OfficeRoom; readonly idle: boolean }) {
  const planned = () => props.room.plan.status === "observed";
  const count = () => (planned() ? props.room.busy_workers : props.room.desks.length);
  const full = () =>
    planned() &&
    (count() >= props.room.limit || props.room.live_workers >= ISSUE_FLOW_LIVE_WORKER_LIMIT);
  const slots = () =>
    Array.from(
      { length: Math.max(ISSUE_FLOW_WORKER_LIMIT, props.room.limit, count()) },
      (_, idx) => idx,
    );
  const text = () =>
    props.idle
      ? "—"
      : !planned()
        ? t("board.office.meter.noPlan", { count: count() })
        : t(full() ? "board.office.meter.full" : "board.office.meter", {
            count: count(),
            limit: props.room.limit,
          });

  return (
    <View class="flex-row items-center gap-2">
      <View class="flex-row items-center gap-0.5">
        <Each of={slots()} key={(idx) => String(idx)}>
          {(idx) => (
            <View
              class={`w-2 h-3 rounded-[2px] ${
                idx() < count()
                  ? "bg-info"
                  : idx() < props.room.limit
                    ? "border border-muted-foreground"
                    : "border border-border"
              }`}
            />
          )}
        </Each>
      </View>
      <Text
        class={`text-[12px] ${full() ? "text-warning-text" : "text-foreground"}`}
        style={{ fontFamily: FONT_MONO }}
      >
        {text()}
      </Text>
    </View>
  );
}

interface PanelView {
  readonly eyebrow: string;
  readonly title: string;
  readonly sub: string;
  readonly rows: readonly (readonly [string, string, string?])[];
  readonly command: string | null;
  readonly portrait: readonly ScenePath[] | null;
  readonly issue: number | null;
}

function doorState(room: OfficeRoom): string | null {
  return room.merge_policy === null
    ? null
    : t(`board.office.door.${room.merge_policy}.${room.merge_waits > 0 ? "waiting" : "quiet"}`);
}

function leadPanel(
  seat: "orchestrator" | "advisor",
  lead: OfficeLead,
  room: OfficeRoom,
  planText: string,
  command: string,
  frame: number,
): PanelView {
  const seatRows = [
    [t("board.office.panel.seat"), lead.address] as const,
    [t("board.office.panel.turn"), lead.status ?? t("board.office.panel.none")] as const,
    ...(lead.status_msg === null
      ? []
      : ([[t("board.office.panel.message"), lead.status_msg] as const] as const)),
  ];
  return {
    eyebrow: seat === "orchestrator" ? "ORCHESTRATOR" : "ADVISOR",
    title: t(`board.office.lead.${seat}`),
    sub: agentName(lead.agent),
    rows:
      seat === "orchestrator"
        ? [
            [t("board.office.panel.role"), "coordinator · integrator"],
            ...seatRows,
            [t("board.office.plan"), planText],
            [t("board.office.panel.limit"), String(room.limit)],
            [t("board.office.panel.queue"), String(room.queue.length)],
          ]
        : [[t("board.office.panel.role"), t("board.office.panel.role.advisor")], ...seatRows],
    command,
    portrait: agentPortrait(sceneAgent(lead.agent), stageOutfit(seat), frame),
    issue: null,
  };
}

function panelView(
  key: string,
  room: OfficeRoom,
  parent: number | null,
  defaultBranch: string | null,
  planText: string,
  frame: number,
): PanelView {
  const none = t("board.office.panel.none");
  const board = `rh board --parent ${parent ?? "<n>"}`;
  const queueIndex = room.queue.findIndex((e) => key === `queue:${e.pr}`);
  if (queueIndex >= 0) {
    const entry = room.queue[queueIndex]!;
    return {
      eyebrow: "WORKER · QUEUE",
      title: `PR #${entry.pr} ${entry.title}`,
      sub: agentName(entry.agent),
      rows: [
        [t("board.office.panel.state"), t("board.office.panel.queue.state")],
        ["Issue", entry.issue === null ? none : `#${entry.issue}`],
        [t("board.office.panel.acceptance"), "not_accepted"],
        [t("board.office.panel.seat"), t("board.office.panel.queue.seat")],
        ...entry.messages.map(
          ({ address, text }) => [`${t("board.office.panel.message")} ${address}`, text] as const,
        ),
      ],
      command: `gh pr view ${entry.pr}`,
      portrait: agentPortrait(sceneAgent(entry.agent), queueOutfit(queueIndex), frame),
      issue: entry.issue,
    };
  }
  const deskIndex = room.desks.findIndex((d) => key === `desk:${d.address}`);
  if (deskIndex >= 0) {
    const d = room.desks[deskIndex]!;
    const num = deskNumber(d);
    return {
      eyebrow: `${d.seat.toUpperCase()} · SEAT ${deskIndex + 1}`,
      title: d.title === null ? num : `${num} ${d.title}`,
      sub: agentName(d.agent),
      rows: [
        [t("board.office.panel.state"), deskStateName(d)],
        [t("board.office.panel.branch"), d.branch ?? none],
        ["PR", d.pr === null ? t("board.office.panel.noPr") : `#${d.pr}`],
        [
          t("board.office.panel.source"),
          t(`board.office.source.${d.state}` as OperatorMessageKey, {
            status: d.status ?? t("board.office.source.unreported"),
          }),
        ],
        ...(d.status_msg === null
          ? []
          : ([[t("board.office.panel.message"), d.status_msg] as const] as const)),
      ],
      command:
        d.pr !== null
          ? `gh pr checks ${d.pr}`
          : d.issue !== null
            ? `gh issue view ${d.issue} --comments`
            : `hc read ${d.address}`,
      portrait: agentPortrait(sceneAgent(d.agent), deskOutfit(deskIndex), frame),
      issue: d.drawerIssue,
    };
  }
  if (key === "queue") {
    return {
      eyebrow: "QUEUE",
      title: t("board.office.queue", { count: room.queue.length }),
      sub: t("board.office.panel.queue.sub"),
      rows: room.queue.map((e) => [`PR #${e.pr}`, e.title, `queue:${e.pr}`] as const),
      command: "gh pr list --state open",
      portrait: null,
      issue: null,
    };
  }
  if (key === "door") {
    return {
      eyebrow: "MAIN",
      title: t("board.office.panel.door"),
      sub: t("board.office.panel.door.sub"),
      rows: [
        [t("board.office.panel.state"), doorState(room) ?? none],
        [
          t("board.office.panel.door.mode"),
          room.merge_policy === null ? none : `acceptance_merge ${room.merge_policy}`,
        ],
        [t("board.office.panel.door.waits"), String(room.merge_waits)],
      ],
      command:
        defaultBranch === null
          ? null
          : `gh pr list --base ${defaultBranch} --state merged --limit 5`,
      portrait: null,
      issue: null,
    };
  }
  if (key === "tray") {
    const entries = [
      ...room.holds.map((h) => [`#${h.issue}`, t("board.office.hold", { reason: h.reason })] as const),
      ...room.backlog.map((e) => [`#${e.issue}`, e.title] as const),
    ];
    return {
      eyebrow: "BACKLOG",
      title: t("board.office.panel.tray", { count: entries.length }),
      sub: t("board.office.panel.tray.sub"),
      rows: entries.length === 0 ? [[none, t("board.office.panel.tray.empty")]] : entries,
      command: board,
      portrait: null,
      issue: null,
    };
  }
  if (key === "advisor" && room.advisor !== null) {
    return leadPanel("advisor", room.advisor, room, planText, board, frame);
  }
  if (room.orchestrator !== null) {
    return leadPanel("orchestrator", room.orchestrator, room, planText, board, frame);
  }
  return {
    eyebrow: "ORCHESTRATOR",
    title: t("board.office.lead.orchestrator"),
    sub: t("board.office.panel.noOrchestrator"),
    rows: [
      [t("board.office.plan"), planText],
      [t("board.office.panel.limit"), t("board.office.panel.limit.issueFlow", { limit: room.limit })],
      [t("board.office.panel.queue"), String(room.queue.length)],
    ],
    command: board,
    portrait: null,
    issue: null,
  };
}

const FEED_TONE: Readonly<Record<OfficeFeedEvent["kind"], SemanticTone>> = {
  plan: "neutral",
  ci_failed: "danger",
  queued: "warning",
  accepted: "ok",
};

function feedText(event: OfficeFeedEvent): string {
  if (event.kind === "plan") return t("board.office.feed.plan");
  if (event.kind === "ci_failed") return t("board.office.feed.ci_failed", { number: event.pr });
  if (event.kind === "queued") return t("board.office.feed.queued", { number: event.pr });
  return t("board.office.feed.accepted", { number: event.pr });
}

export interface BoardOfficeRoomProps {
  readonly repository: string;
  readonly repositoryId: string;
  readonly parent: number | null;
  readonly defaultBranch: string | null;
  readonly room: OfficeRoom;
  readonly reading: boolean;
  readonly place: BoardPlace | null;
  readonly origin: string | null;
  readonly setupRows?: readonly ReturnType<typeof officeSetupRows>[number][];
  readonly showSetup?: boolean;
  readonly onOpen: (next: WorkspaceLocation) => void;
  readonly writeBoss?: BossCommandWriter;
  readonly readAdvisor?: AdvisorTranscriptReader;
  readonly writeAdvisor?: AdvisorMessageWriter;
  readonly initialAdvisorTranscript?: AdvisorTranscriptRead;
}

export function BoardOfficeRoom(props: BoardOfficeRoomProps) {
  const { frame, now, still } = useOfficeClock(FRAME_MS);
  const boss = createBossCommands(
    () => props.repositoryId,
    () => props.parent,
    props.writeBoss,
  );
  const picked = signal<string | null>(null);
  const legendOpen = signal(false);
  const confirmCmd = signal<AdvisorBossCommand | null>(null);
  const chatOpen = signal(false);

  const canChat = () => props.room.advisor !== null && props.parent !== null;
  const lit = () => officeLit(props.room);
  const night = () => !lit();
  const idle = () => !lit() && props.parent === null;
  const repoShort = () => props.repository.split("/").at(-1) ?? props.repository;

  const planText = () => {
    const plan = props.room.plan;
    if (props.reading) return t("board.office.board.reading");
    if (plan.status !== "observed") return t("board.office.plan.none");
    if (plan.revision === null) return t("board.office.plan.observed");
    return t("board.office.plan.revision", { revision: plan.revision });
  };

  const scenePlan = (): SceneRoom["plan"] => {
    const plan = props.room.plan;
    if (props.reading) return "reading";
    return plan.status === "observed"
      ? { revision: plan.revision, order: plan.merge_order, limit: plan.worker_limit }
      : null;
  };

  const selected = computed(() => {
    const queueEntries = new Set(props.room.queue.map((e) => `queue:${e.pr}`));
    const keys = new Set([
      ...props.room.desks.map(deskKey),
      ...queueEntries,
      "queue",
      "door",
      "tray",
      ...(props.room.orchestrator === null ? [] : ["orchestrator"]),
      ...(props.room.advisor === null ? [] : ["advisor"]),
    ]);
    const p = picked();
    if (p !== null && keys.has(p)) return p;
    const first = props.room.desks[0];
    return first !== undefined ? deskKey(first) : "orchestrator";
  });

  const scene = computed(() =>
    composeRoom(
      {
        name: repoShort(),
        parent: props.parent,
        lit: lit(),
        orchestrator:
          props.room.orchestrator === null ? null : sceneAgent(props.room.orchestrator.agent),
        advisor: props.room.advisor === null ? null : sceneAgent(props.room.advisor.agent),
        plan: scenePlan(),
        limit: props.room.limit,
        desks: props.room.desks.map((d) => ({
          key: deskKey(d),
          agent: sceneAgent(d.agent),
          state: d.state,
          number: deskNumber(d),
          label: deskStateName(d),
        })),
        queue: props.room.queue.map((e) => ({
          key: `queue:${e.pr}`,
          agent: sceneAgent(e.agent),
          pr: e.pr,
        })),
        tray: props.room.backlog.length + props.room.holds.length,
        mergeWait: props.room.merge_waits > 0 ? props.room.merge_policy : null,
        mines: new Map(
          props.room.desks.flatMap((d) => {
            const rule = props.room.mines.get(d.address);
            return rule === undefined ? [] : [[deskKey(d), rule] as const];
          }),
        ),
        text: {
          noParent: t("board.office.noParent"),
          orchestrator: t("board.office.lead.orchestrator"),
          advisor:
            props.room.advisor === null
              ? t("board.office.lead.notConnected")
              : t("board.office.lead.advisor"),
          tray: t("board.office.backlog", {
            count: props.room.backlog.length + props.room.holds.length,
          }),
          queue: t("board.office.queue", { count: props.room.queue.length }),
          seat: (idx) => t("board.office.desk.number", { number: idx + 1 }),
          free: t("board.office.desk.free"),
          roped: t("board.office.desk.roped"),
          mine: (rule) => t("board.office.boss.mine.tag", { rule }),
          say: (command) => t(`board.office.boss.${command}.say`),
        },
      },
      {
        frame: frame(),
        night: night(),
        advisorBusy:
          props.room.advisor !== null &&
          advisorTurnState(props.room.advisor.status) === "running",
        effect: sceneEffect(boss.effect(), now(), still()),
      },
    ),
  );

  const pick = (key: string) => {
    picked.set(
      key === "board"
        ? props.room.advisor === null
          ? "orchestrator"
          : "advisor"
        : key,
    );
    if (key === "advisor" && canChat()) chatOpen.set(true);
  };

  const openIssue = (issue: number) => {
    if (props.parent === null) return;
    props.onOpen(
      boardLocation({
        repository_id: props.repositoryId,
        parent: props.parent,
        issue,
        layout: "office",
      }),
    );
  };

  const view = computed(() =>
    panelView(
      selected(),
      props.room,
      props.parent,
      props.defaultBranch,
      planText(),
      frame(),
    ),
  );

  const turn = computed(() =>
    props.room.advisor === null ? "unknown" : advisorTurnState(props.room.advisor.status),
  );

  return (
    <View testID="board-office-room" class="gap-4">
      <View class="flex-row items-center gap-2">
        <RhButton
          testID="office-crumb-home"
          size="sm"
          variant="ghost"
          label={t("board.office.crumb")}
          onPress={() => props.onOpen(boardHomeLocation("office"))}
        />
        <Text class="text-[12px] text-muted-foreground">/</Text>
        <Text class="text-[13px] font-semibold text-strong" style={{ fontFamily: FONT_MONO }}>
          {repoShort()}
        </Text>
        <RhBadge
          tone="neutral"
          mono
          label={
            props.parent === null
              ? t("board.office.parent.none")
              : t("board.office.parent", { number: props.parent })
          }
        />
        <If
          when={props.reading}
          else={
            <If
              when={props.room.plan.status === "observed"}
              else={
                <RhBadge
                  tone={props.parent === null ? "neutral" : "warning"}
                  label={idle() ? t("board.office.idle") : t("board.office.plan.none")}
                />
              }
            >
              <RhBadge tone="ok" mono label={planText()} />
            </If>
          }
        >
          <RhBadge tone="neutral" label={t("board.office.board.reading")} />
        </If>
      </View>

      <View class="flex-row flex-wrap items-center justify-between gap-3">
        <SeatMeter room={props.room} idle={idle()} />
        <View class="flex-row flex-wrap items-center gap-2">
          <If when={canChat()}>
            {ADVISOR_BOSS_COMMANDS.map((cmd) => {
              const left = () => Math.max((boss.cooldowns()[cmd] ?? 0) - now(), 0);
              const locked = () => turn() !== "over" || boss.sending() || left() > 0;
              const name = () => t(`board.office.boss.${cmd}`);
              const tStatus = turn();
              const label = () =>
                tStatus === "running" || tStatus === "unknown"
                  ? t(`board.office.boss.turn.${tStatus}` as const, { name: name() })
                  : left() > 0
                    ? `${name()} ${clockText(left())}`
                    : name();
              return (
                <Button
                  testID={`office-boss-${cmd}`}
                  disabled={locked()}
                  onPress={() => confirmCmd.set(cmd)}
                  class="flex-row items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1.5 hover:bg-fill-hover disabled:opacity-50"
                >
                  <BossIconCanvas command={cmd} night={night()} />
                  <Text class="text-[12px] font-medium text-strong" style={{ fontFamily: FONT_MONO }}>
                    {label()}
                  </Text>
                </Button>
              );
            })}
          </If>
          <RhButton
            testID="office-legend-open"
            size="sm"
            variant="outline"
            label={t("board.office.legend.open")}
            onPress={() => legendOpen.set(true)}
          />
        </View>
      </View>

      <If when={boss.notice()}>
        {(notice) => (
          <If
            when={notice().state === "reload_required"}
            else={
              <RhErrorBanner
                tone="warning"
                title={bossNoticeText(
                  notice() as Exclude<BossNotice, { readonly state: "reload_required" }>,
                  Math.max((boss.cooldowns()[notice().command] ?? 0) - now(), 0),
                )}
              />
            }
          >
            <RhErrorBanner
              tone="warning"
              title={t("write.reload.title")}
              detail={t("write.reload.body")}
            />
          </If>
        )}
      </If>

      <View class="flex-row flex-wrap items-start gap-4">
        <View
          class="rounded-xl border-2 border-border overflow-hidden bg-recessed shrink-0 relative"
          style={{
            width: scene().width * ROOM_SCALE,
            height: scene().height * ROOM_SCALE,
          }}
        >
          <PixelSceneCanvas
            testID="office-room-canvas"
            width={scene().width}
            height={scene().height}
            displayWidth={scene().width * ROOM_SCALE}
            displayHeight={scene().height * ROOM_SCALE}
            night={night}
            paths={() => scene().paths}
          />

          <Each of={scene().labels} key={(lbl) => `${lbl.x}:${lbl.y}:${lbl.kind}`}>
            {(lbl) => {
              const w = () => lbl().width;
              return (
                <View
                  class="absolute pointer-events-none px-1"
                  style={{
                    left: lbl().x * ROOM_SCALE,
                    top: lbl().y * ROOM_SCALE,
                    ...(w() !== undefined ? { width: w()! * ROOM_SCALE } : {}),
                  }}
                >
                  <Text class="text-[10px] font-semibold text-strong" style={{ fontFamily: FONT_MONO }}>
                    {lbl().text}
                  </Text>
                </View>
              );
            }}
          </Each>

          <Each of={scene().deskLabels} key={(lbl) => `${lbl.x}:${lbl.y}`}>
            {(lbl) => (
              <View
                class={`absolute pointer-events-none flex-row items-center gap-1 ${
                  lbl().dim ? "opacity-50" : ""
                }`}
                style={{
                  left: lbl().x * ROOM_SCALE,
                  top: lbl().y * ROOM_SCALE,
                }}
              >
                <Text class="text-[10px] font-semibold text-strong" style={{ fontFamily: FONT_MONO }}>
                  {lbl().number}
                </Text>
                <Text
                  class={`text-[10px] ${SCENE_TONE_COLOR[lbl().tone]}`}
                  style={{ fontFamily: FONT_MONO }}
                >
                  {lbl().text}
                </Text>
              </View>
            )}
          </Each>

          <Each of={scene().hits} key={(h) => `${h.key}:${h.x}:${h.y}`}>
            {(hit) => (
              <Button
                testID={`office-hit-${hit().key}`}
                accessibilityLabel={hit().key}
                onPress={() => pick(hit().key)}
                class={`absolute rounded-md ${
                  selected() === hit().key ? "border-2 border-primary" : "border border-transparent"
                }`}
                style={{
                  left: hit().x * ROOM_SCALE,
                  top: hit().y * ROOM_SCALE,
                  width: hit().width * ROOM_SCALE,
                  height: hit().height * ROOM_SCALE,
                }}
              />
            )}
          </Each>

          <Each of={scene().tags} key={(tg) => `${tg.x}:${tg.y}:${tg.tone}`}>
            {(tg) => (
              <View
                class={`absolute pointer-events-none rounded px-1.5 py-0.5 ${
                  tg().tone === "mine" ? "bg-warning-tint" : "bg-card border border-border"
                }`}
                style={{
                  left: tg().x * ROOM_SCALE,
                  top: tg().y * ROOM_SCALE,
                }}
              >
                <Text class="text-[10px] font-semibold text-strong" style={{ fontFamily: FONT_MONO }}>
                  {tg().text}
                </Text>
              </View>
            )}
          </Each>
        </View>

        <View class="flex-1 min-w-[260px] gap-4">
          <RhCard testID="office-detail-panel" class="p-4 gap-3">
            <View class="flex-row items-center gap-3">
              <If when={view().portrait}>
                {(p) => (
                  <PixelSceneCanvas
                    width={26}
                    height={26}
                    displayWidth={52}
                    displayHeight={52}
                    night={night}
                    paths={() => p()}
                  />
                )}
              </If>
              <View class="flex-1 min-w-0 gap-0.5">
                <Text
                  class="text-[10px] font-semibold text-muted-foreground"
                  style={{ fontFamily: FONT_MONO }}
                >
                  {view().eyebrow}
                </Text>
                <If
                  when={view().issue !== null}
                  else={
                    <Text class="text-[15px] font-semibold text-strong">{view().title}</Text>
                  }
                >
                  <Button
                    testID="office-panel-open-issue"
                    onPress={() => openIssue(view().issue!)}
                    class="self-start"
                  >
                    <Text class="text-[15px] font-semibold text-primary">{view().title}</Text>
                  </Button>
                </If>
                <Text class="text-[12px] text-muted-foreground">{view().sub}</Text>
              </View>
            </View>

            <View class="gap-1.5">
              <Each of={view().rows} key={([term]) => term}>
                {(row) => (
                  <If
                    when={row()[2]}
                    else={<RhKeyValue label={row()[0]} value={row()[1]} />}
                  >
                    {(pickKey) => (
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-[12px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
                          {row()[0]}
                        </Text>
                        <Button onPress={() => picked.set(pickKey())}>
                          <Text class="text-[12px] text-primary">{row()[1]}</Text>
                        </Button>
                      </View>
                    )}
                  </If>
                )}
              </Each>
            </View>

            <If
              when={view().command}
              else={
                <Text class="text-[12px] text-muted-foreground">
                  {t("board.office.panel.noBranch")}
                </Text>
              }
            >
              {(cmd) => (
                <View class="flex-row items-center justify-between gap-2 rounded-md border border-hairline bg-recessed px-2.5 py-1.5">
                  <Text class="flex-1 min-w-0 text-[12px] text-strong truncate" style={{ fontFamily: FONT_MONO }}>
                    {`$ ${cmd()}`}
                  </Text>
                  <CopyButton label={t("copy.commandLabel")} value={cmd()} />
                </View>
              )}
            </If>

            <If when={canChat() && selected() === "advisor"}>
              <RhButton
                testID="office-advisor-chat"
                size="sm"
                variant="primary"
                label={t("board.office.advisor.chat")}
                onPress={() => chatOpen.set(true)}
              />
            </If>
          </RhCard>

          <RhCard class="p-4 gap-2">
            <RhSectionHeader title={t("board.office.feed")} />
            <If
              when={props.room.feed.length > 0}
              else={
                <View class="flex-row items-center gap-2">
                  <RhStatusDot tone="neutral" />
                  <Text class="text-[12px] text-muted-foreground">
                    {props.reading
                      ? t("board.office.board.reading")
                      : !lit()
                        ? t("board.office.feed.noSeats")
                        : props.parent === null
                          ? t("board.office.feed.noParent")
                          : t("board.office.feed.none")}
                  </Text>
                </View>
              }
            >
              <Each
                of={props.room.feed}
                key={(ev) => `${ev.kind}:${ev.at}:${ev.kind === "plan" ? "" : ev.pr}`}
              >
                {(ev) => (
                  <View class="flex-row items-center gap-2">
                    <RhStatusDot tone={FEED_TONE[ev().kind]} />
                    <Text class="text-[12px] text-foreground">{feedText(ev())}</Text>
                  </View>
                )}
              </Each>
            </If>
          </RhCard>
        </View>
      </View>

      <If when={props.showSetup && props.setupRows}>
        <OfficeSetupChecklist rows={props.setupRows!} />
      </If>

      <If when={legendOpen()}>
        <LegendDialog open={legendOpen()} onClose={() => legendOpen.set(false)} />
      </If>

      <BossConfirmDialog
        command={confirmCmd()}
        parent={props.parent}
        frame={frame()}
        onCancel={() => confirmCmd.set(null)}
        onConfirm={(cmd) => {
          confirmCmd.set(null);
          boss.send(cmd);
        }}
      />

      <If when={chatOpen() && canChat()}>
        <OfficeAdvisorDialog
          open={chatOpen()}
          origin={props.origin}
          repositoryId={props.repositoryId}
          parent={props.parent!}
          agentRaw={props.room.advisor!.agent}
          agentLabel={agentName(props.room.advisor!.agent)}
          initialTranscript={props.initialAdvisorTranscript}
          read={props.readAdvisor}
          write={props.writeAdvisor}
          onClose={() => chatOpen.set(false)}
        />
      </If>
    </View>
  );
}
