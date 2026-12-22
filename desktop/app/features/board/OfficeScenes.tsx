import { computed, signal, Text, View } from "nsh";
import { WorkerTile } from "../../components/WorkerTile";
import { t, type OperatorMessageKey } from "../../i18n";
import type { OfficeArtName } from "../../theme/office-art";
import { FONT_DISPLAY } from "../../theme/fonts";
import { Badge, Button, Card, CardTitle, Icon, Separator, type BadgeVariant } from "../../ui";
import {
  BUILDING_FLOOR_X,
  BUILDING_ROOMS,
  buildingDesks,
  ROOM_DESKS,
  ROOM_GATEKEEPER,
  ROOM_ORCHESTRATOR,
  ROOM_THINGS,
  type PictureRect,
} from "./office-layout";
import type {
  OfficeBuildingView,
  OfficeDesk,
  OfficeDeskState,
  OfficePlanMark,
  OfficeRoomView,
  OfficeThing,
  OfficeWaitKind,
} from "./office-view";
import { PixelArt, pixelArtSize, PixelScene, type PixelLayer } from "./PixelArt";
import type { WorkerFamily } from "../home/home-view";

const SPRITE: Readonly<Record<WorkerFamily, OfficeArtName>> = {
  claude: "claude",
  codex: "codex",
  pi: "pi",
  agy: "cat",
};

const BUILDING_DESK: Readonly<Record<WorkerFamily, OfficeArtName>> = {
  claude: "desk-claude",
  codex: "desk-codex",
  pi: "desk-pi",
  agy: "desk-cat",
};

/** The building picture with each room lit or dark, and each busy worker at a desk. */
function buildingLayers(view: OfficeBuildingView): readonly PixelLayer[] {
  const rooms = new Map(view.rooms.map(room => [`${room.floor}:${room.room}`, room]));
  const layers: PixelLayer[] = [{ name: "building", x: 0, y: 0 }];
  for (const [key, rect] of Object.entries(BUILDING_ROOMS)) {
    const room = rooms.get(key);
    layers.push({ name: room ? "floor-lit" : "floor-dark", x: BUILDING_FLOOR_X, y: rect.y, clip: rect });
    if (!room) continue;
    buildingDesks(rect).slice(0, room.workers.length).forEach((desk, index) => {
      layers.push({ name: BUILDING_DESK[room.workers[index]!], x: desk.x, y: desk.y, clip: rect });
    });
  }
  return layers;
}

const DESK_BADGE: Readonly<Record<OfficeDeskState, { readonly key: OperatorMessageKey; readonly variant: BadgeVariant } | null>> = {
  working: null,
  waiting: { key: "console.office.desk.waiting", variant: "warning" },
  stuck: { key: "console.office.desk.stuck", variant: "danger" },
  woken: { key: "console.office.desk.woken", variant: "info" },
};

const WAIT_LABEL: Readonly<Record<OfficeWaitKind, OperatorMessageKey>> = {
  question: "console.wait.question",
  authorization: "console.wait.authorization",
  review: "console.wait.review",
};

const PLAN_MARK: Readonly<Record<OfficePlanMark, { readonly icon: "circle-check" | "circle-dot" | "circle"; readonly color: string }>> = {
  done: { icon: "circle-check", color: "text-success-text" },
  now: { icon: "circle-dot", color: "text-brand-text" },
  later: { icon: "circle", color: "text-muted-foreground" },
};

const BOSS: readonly { readonly id: string; readonly key: OperatorMessageKey }[] = [
  { id: "stick", key: "console.office.boss.stick" },
  { id: "carrot", key: "console.office.boss.carrot" },
  { id: "sweep", key: "console.office.boss.sweep" },
  { id: "pace", key: "console.office.boss.pace" },
];

function at(rect: PictureRect | { readonly x: number; readonly y: number }) {
  return "width" in rect
    ? { left: rect.x, top: rect.y, width: rect.width, height: rect.height }
    : { left: rect.x, top: rect.y };
}

/** A transparent press target over the picture; its label carries the words the picture shows. */
function Hit(props: {
  readonly rect: PictureRect;
  readonly label: string;
  readonly selected?: boolean;
  readonly testID: string;
  readonly onPress: () => void;
}) {
  return (
    <View class="absolute" style={at(props.rect)}>
      <Button
        testID={props.testID} variant="overlay" size="icon" class="size-full"
        selected={Boolean(props.selected)} accessibilityLabel={props.label} onPress={props.onPress}
      />
    </View>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Building: one floor per repository, one room per parent.

export interface OfficeBuildingActions {
  readonly onOpenRoom?: (roomId: string) => void;
  /** Whether a room has a view to open. A room without one shows its name only. */
  readonly canOpen?: (roomId: string) => boolean;
  readonly onOpenWait?: (waitId: string) => void;
}

export function OfficeBuilding(props: { readonly view: OfficeBuildingView } & OfficeBuildingActions) {
  const view = () => props.view;
  const size = pixelArtSize("building");
  return (
    <View testID="office-building" class="gap-4">
      <View class="flex-row flex-wrap items-center gap-2">
        <If when={view().waiting !== null}>
          <Badge variant="warning">{t("console.office.waits", { count: view().waiting! })}</Badge>
        </If>
        <Badge variant="secondary">{t("console.office.busy", { count: view().busy })}</Badge>
        <Badge variant={view().stuck ? "danger" : "ghost"}>{t("console.office.stuck", { count: view().stuck })}</Badge>
        <View class="flex-1" />
        <If when={view().updated}>{updated => (
          <Text class="text-xs text-muted-foreground">{t("console.office.updated", { time: updated() })}</Text>
        )}</If>
      </View>
      <View class="flex-row flex-wrap gap-4 items-start">
        <View class="gap-2">
          <View class="relative" style={{ width: size.width, height: size.height }}>
            <PixelScene width={size.width} height={size.height} layers={buildingLayers(view())} testID="office-building-art" />
            <Each of={view().rooms} key={room => room.id}>
              {room => {
                const rect = BUILDING_ROOMS[`${room().floor}:${room().room}`];
                return (
                  <If when={rect}>{place => (
                    <View class="absolute" style={at(place())}>
                      <View class="pointer-events-none absolute flex-row gap-1" style={{ left: 4, top: -10 }}>
                        <Badge overPicture variant={room().waiting ? "warning" : "outline"}>
                          {room().room === 0 ? `${room().repository} · ${room().title}` : room().title}
                        </Badge>
                      </View>
                      <If when={props.onOpenRoom && (props.canOpen?.(room().id) ?? true)}>
                        <Button
                          testID={`office-room-${room().id}`} variant="overlay" size="icon" class="size-full"
                          accessibilityLabel={`${room().repository} ${room().title}`}
                          onPress={() => props.onOpenRoom?.(room().id)}
                        />
                      </If>
                    </View>
                  )}</If>
                );
              }}
            </Each>
            <Each of={view().empty} key={floor => floor.repository}>
              {floor => {
                const rect = BUILDING_ROOMS[`${floor().floor}:0`];
                return (
                  <If when={rect}>{place => (
                    <View class="pointer-events-none absolute" style={{ left: place().x + 4, top: place().y - 10 }}>
                      <Badge overPicture variant="ghost">{floor().repository}</Badge>
                    </View>
                  )}</If>
                );
              }}
            </Each>
          </View>
          <If when={view().others.length > 0}>
            <View class="flex-row flex-wrap gap-1" testID="office-others">
              <Each of={view().others} key={name => name}>
                {name => <Badge variant="ghost">{name()}</Badge>}
              </Each>
            </View>
          </If>
        </View>
        <Card size="sm" class="flex-1 min-w-60 gap-2" testID="office-queue">
          <CardTitle>{t("console.office.waitsTitle")}</CardTitle>
          <If when={view().waiting === null}>
            <Text class="text-sm text-muted-foreground">{t("console.waits.unknown")}</Text>
          </If>
          <Each of={view().queue} key={item => item.id}>
            {item => (
              <View class="gap-2">
                <Separator />
                <Button variant="ghost" class="justify-start" onPress={() => props.onOpenWait?.(item().id)}>
                  <View class="flex-row items-center gap-2">
                    <Badge variant="warning">{t(WAIT_LABEL[item().kind])}</Badge>
                    <Text class="text-sm text-foreground">{item().target}</Text>
                  </View>
                </Button>
              </View>
            )}
          </Each>
        </Card>
      </View>
    </View>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Room: one parent. Desks are assignments; the inspector says in words what the picture shows.

export interface OfficeRoomActions {
  readonly onBack?: () => void;
  readonly onOpenChat?: (focus: string) => void;
  readonly onOpenPane?: () => void;
  /** The inspector says answered only after this resolves `true`. Without it, the choices cannot be pressed. */
  readonly onAnswer?: (deskId: string, choiceId: string) => boolean | Promise<boolean>;
  /** A boss command goes to the orchestrator as an ordinary mailbox message. */
  readonly onBoss?: (command: string) => void;
  /** Whether a boss command can be sent now; a command that is cooling down or in flight cannot. */
  readonly canBoss?: (command: string) => boolean;
}

type Selection = { readonly desk: OfficeDesk } | { readonly thing: OfficeThing };

interface DeskAnswers {
  readonly confirmed: (questionId: string) => string | null;
  readonly pending: (questionId: string) => boolean;
  readonly pick: (deskId: string, questionId: string, choiceId: string, label: string) => void;
  readonly live: boolean;
}

function DeskInspector(props: { readonly desk: OfficeDesk; readonly actions: OfficeRoomActions; readonly answers: DeskAnswers }) {
  const desk = props.desk;
  return (
    <View class="gap-3">
      <View class="flex-row items-center gap-3">
        <If when={desk.family}>{family => (
          <WorkerTile family={family()} label={desk.tag} size="md" running={desk.state === "working"} />
        )}</If>
        <View class="flex-1 gap-0.5">
          <Text class="text-sm font-semibold text-strong">{desk.title}</Text>
          <Text class="text-sm text-foreground">{desk.doing}</Text>
        </View>
      </View>
      <If when={desk.question}>{question => {
        const answer = () => question().answer ?? props.answers.confirmed(question().id);
        return (
          <Card variant="muted" size="xs" class="gap-2">
            <Text class="text-sm font-medium text-strong">{question().text}</Text>
            <If when={answer() === null} else={
              <Text testID={`office-answer-${desk.id}`} class="text-sm text-success-text">
                {t("console.office.answered", { choice: answer() ?? "" })}
              </Text>
            }>
              <View class="flex-row flex-wrap gap-2">
                <Each of={question().choices} key={choice => choice.id}>
                  {choice => (
                    <Button size="sm" variant="outline" testID={`office-choice-${desk.id}-${choice().id}`}
                      disabled={!props.answers.live || props.answers.pending(question().id)}
                      onPress={() => props.answers.pick(desk.id, question().id, choice().id, choice().label)}>
                      {choice().label}
                    </Button>
                  )}
                </Each>
              </View>
            </If>
          </Card>
        );
      }}</If>
      <View class="gap-1">
        <Each of={desk.plan} key={step => step.text}>
          {step => (
            <View class="flex-row items-center gap-2">
              <Icon name={PLAN_MARK[step().mark].icon} class={`size-3.5 ${PLAN_MARK[step().mark].color}`} />
              <Text class={step().mark === "later" ? "text-sm text-muted-foreground" : "text-sm text-foreground"}>
                {step().text}
              </Text>
            </View>
          )}
        </Each>
      </View>
      <If when={desk.since}>{since => (
        <View class="flex-row gap-2">
          <Text class="w-16 text-xs text-muted-foreground">{t("console.office.started")}</Text>
          <Text class="text-xs text-foreground">{since()}</Text>
        </View>
      )}</If>
      <If when={props.actions.onOpenChat !== undefined}>
        <Button size="sm" variant="outline" testID="office-open-conversation" onPress={() => props.actions.onOpenChat?.(desk.id)}>
          {t("console.office.openChat")}
        </Button>
      </If>
    </View>
  );
}

function ThingInspector(props: { readonly thing: OfficeThing; readonly actions: OfficeRoomActions }) {
  const thing = props.thing;
  return (
    <View class="gap-3">
      <Text class="text-sm font-semibold text-strong">{thing.title}</Text>
      <If when={thing.doing}>{doing => <Text class="text-sm text-foreground">{doing()}</Text>}</If>
      <Each of={thing.facts} key={fact => fact.label}>
        {fact => (
          <View class="flex-row gap-2">
            <Text class="w-24 text-xs text-muted-foreground">{fact().label}</Text>
            <Text class="flex-1 text-xs text-foreground">{fact().value}</Text>
          </View>
        )}
      </Each>
      <If when={thing.action === "pane" && props.actions.onOpenPane !== undefined}>
        <Button size="sm" testID={`office-pane-${thing.id}`} onPress={() => props.actions.onOpenPane?.()}>
          {t("console.office.openPane")}
        </Button>
      </If>
      <If when={thing.action === "chat" && props.actions.onOpenChat !== undefined}>
        <Button size="sm" variant="outline" testID="office-open-conversation" onPress={() => props.actions.onOpenChat?.(thing.id)}>
          {t("console.office.openChat")}
        </Button>
      </If>
    </View>
  );
}

export function OfficeRoomScene(props: { readonly view: OfficeRoomView } & OfficeRoomActions) {
  const view = () => props.view;
  // Accepted answers live with the room, keyed by question, so they survive the inspector being rebuilt.
  const confirmed = signal<ReadonlyMap<string, string>>(new Map());
  const pending = signal<ReadonlySet<string>>(new Set());
  const answers: DeskAnswers = {
    confirmed: (id) => confirmed().get(id) ?? null,
    pending: (id) => pending().has(id),
    live: props.onAnswer !== undefined,
    pick: (deskId, questionId, choiceId, label) => {
      const send = props.onAnswer;
      if (!send || pending().has(questionId)) return;
      pending.update(set => new Set([...set, questionId]));
      void Promise.resolve()
        .then(() => send(deskId, choiceId))
        .catch(() => false)
        .then((accepted) => {
          pending.update(set => new Set([...set].filter(key => key !== questionId)));
          if (accepted) confirmed.update(map => new Map([...map, [questionId, label]]));
        });
    },
  };
  const desks = computed(() => view().desks.slice(0, ROOM_DESKS.length));
  const things = computed(() => new Map(view().things.map(thing => [thing.id, thing])));
  const picked = signal<string>(desks()[0] ? `desk:${desks()[0]!.id}` : "orchestrator");
  const selection = computed<Selection | null>(() => {
    const key = picked();
    if (key.startsWith("desk:")) {
      const desk = desks().find(row => `desk:${row.id}` === key);
      if (desk) return { desk };
    } else {
      const thing = things().get(key as OfficeThing["id"]);
      if (thing) return { thing };
    }
    // A live room can lose the picked desk or thing; the inspector then shows the first one left.
    const first = desks()[0];
    if (first) return { desk: first };
    const thing = view().things[0];
    return thing ? { thing } : null;
  });
  const inspected = computed(() => {
    const shown = selection();
    return shown === null ? [] : [{ key: JSON.stringify(shown), selection: shown }];
  });
  const size = pixelArtSize("room");
  const thingHits = computed(() => (Object.keys(ROOM_THINGS) as (keyof typeof ROOM_THINGS)[])
    .filter(id => things().has(id))
    .map(id => ({ id, rect: ROOM_THINGS[id], label: things().get(id)!.title })));
  return (
    <View testID="office-room" class="gap-4">
      <View class="flex-row flex-wrap items-center gap-2">
        <Button size="sm" variant="ghost" onPress={() => props.onBack?.()}>
          <Icon name="chevron-left" />
          {t("console.office.back")}
        </Button>
        <Text role="header" class="text-lg font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
          {view().title === "" ? view().repository : t("console.office.room", { repository: view().repository, title: view().title })}
        </Text>
        <If when={(view().waiting ?? 0) > 0}>
          <Badge variant="warning">{t("console.office.waits", { count: view().waiting! })}</Badge>
        </If>
        <View class="flex-1" />
        <Each of={BOSS} key={command => command.id}>
          {command => (
            <Button size="sm" variant="outline" testID={`office-boss-${command().id}`}
              disabled={props.onBoss === undefined || !(props.canBoss?.(command().id) ?? true)}
              onPress={() => props.onBoss?.(command().id)}>
              {t(command().key)}
            </Button>
          )}
        </Each>
      </View>
      <View class="flex-row flex-wrap gap-4 items-start">
        <View class="relative" style={{ width: size.width, height: size.height }}>
          <PixelArt name="room" testID="office-room-art" />
          <If when={things().has("orchestrator")}>
            <View class="pointer-events-none absolute" style={at(ROOM_ORCHESTRATOR.worker)}>
              <PixelArt name="claude-headset" />
            </View>
          </If>
          <If when={view().gatekeeperPresent}>
            <View class="pointer-events-none absolute" style={at(ROOM_GATEKEEPER.worker)}>
              <PixelArt name="cat-standing" />
            </View>
          </If>
          <Each of={desks()} key={desk => desk.id}>
            {(desk, index) => {
              const slot = ROOM_DESKS[index()]!;
              const badge = DESK_BADGE[desk().state];
              return (
                <View class="pointer-events-none absolute" style={at(slot.worker)}>
                  <If when={desk().family}>{family => <PixelArt name={SPRITE[family()]} />}</If>
                  <View class="absolute" style={{ left: -18, top: 46 }}>
                    <Badge overPicture variant="outline">{desk().tag}</Badge>
                  </View>
                  <If when={badge}>{b => (
                    <View class="absolute" style={{ left: -6, top: -14 }}>
                      <Badge overPicture variant={b().variant}>{t(b().key)}</Badge>
                    </View>
                  )}</If>
                </View>
              );
            }}
          </Each>
          <Each of={desks()} key={desk => `hit:${desk.id}`}>
            {(desk, index) => (
              <Hit
                rect={ROOM_DESKS[index()]!.hit} testID={`office-desk-${desk().id}`}
                label={`${desk().tag}，${desk().doing}`}
                selected={picked() === `desk:${desk().id}`}
                onPress={() => picked.set(`desk:${desk().id}`)}
              />
            )}
          </Each>
          <If when={things().get("orchestrator")}>{orch => (
            <Hit rect={ROOM_ORCHESTRATOR.hit} testID="office-thing-orchestrator" label={orch().title}
              selected={picked() === "orchestrator"} onPress={() => picked.set("orchestrator")} />
          )}</If>
          <If when={view().gatekeeperPresent ? things().get("gatekeeper") : undefined}>{gate => (
            <Hit rect={ROOM_GATEKEEPER.hit} testID="office-thing-gatekeeper" label={gate().title}
              selected={picked() === "gatekeeper"} onPress={() => picked.set("gatekeeper")} />
          )}</If>
          <Each of={thingHits()} key={hit => hit.id}>
            {hit => (
              <Hit rect={hit().rect} testID={`office-thing-${hit().id}`} label={hit().label}
                selected={picked() === hit().id} onPress={() => picked.set(hit().id)} />
            )}
          </Each>
        </View>
        <Card size="sm" class="flex-1 min-w-72 gap-3" testID="office-inspector">
          {/* Keyed by what it shows, so a new pick or a new read builds a fresh inspector; answers live with the room. */}
          <Each of={inspected()} key={entry => entry.key}>
            {entry => {
              const s = entry().selection;
              return "desk" in s
                ? <DeskInspector desk={s.desk} actions={props} answers={answers} />
                : <ThingInspector thing={s.thing} actions={props} />;
            }}
          </Each>
        </Card>
      </View>
    </View>
  );
}
