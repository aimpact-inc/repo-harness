import { computed, effect, reduceMotion, signal, Text, View, type Accessor, type JSX } from "nsh";
import { WorkerTile } from "../../components/WorkerTile";
import { t, type OperatorMessageKey } from "../../i18n";
import type { OfficeArtName } from "../../theme/office-art";
import { FONT_DISPLAY } from "../../theme/fonts";
import { Badge, Button, Card, CardTitle, Icon, Separator, type BadgeVariant } from "../../ui";
import {
  BUILDING_CARROT,
  BUILDING_DESK_SIGN,
  BUILDING_FLOOR_LAMP,
  BUILDING_FLOORS,
  BUILDING_NEXT_CHECK,
  buildingDesks,
  DESK_SIGNS,
  fitBadge,
  floorPlan,
  ROOM_DESK_CORNERS,
  ROOM_DESKS,
  ROOM_GATEKEEPER,
  ROOM_ORCHESTRATOR,
  ROOM_SIGNS,
  ROOM_THINGS,
  type PictureRect,
} from "./office-layout";
import { floorWords } from "./office-live";
import type {
  OfficeBuildingView,
  OfficeDesk,
  OfficeDeskState,
  OfficePerson,
  OfficePlanMark,
  OfficeRoomView,
  OfficeThing,
} from "./office-view";
import { PixelArt, pixelArtSize, PixelScene } from "./PixelArt";
import type { PixelLayer } from "./pixel-paint";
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

const DESK_BADGE: Readonly<Record<OfficeDeskState, { readonly key: OperatorMessageKey; readonly variant: BadgeVariant } | null>> = {
  working: null,
  resting: null,
  waiting: { key: "console.office.desk.waiting", variant: "warning" },
  stuck: { key: "console.office.desk.stuck", variant: "danger" },
  woken: null,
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

interface Point {
  readonly x: number;
  readonly y: number;
}

function at(rect: PictureRect | Point) {
  return "width" in rect
    ? { left: rect.x, top: rect.y, width: rect.width, height: rect.height }
    : { left: rect.x, top: rect.y };
}

const plus = (corner: Point, offset: Point): Point => ({ x: corner.x + offset.x, y: corner.y + offset.y });

const BLINK_MS = 600;

/** One clock for the signs that call the owner. It stands still, with the signs on, when the owner wants less motion. */
function createBlink(): Accessor<boolean> {
  const on = signal(true);
  effect(() => {
    if (reduceMotion()) {
      on.set(true);
      return;
    }
    const timer = setInterval(() => on.update(value => !value), BLINK_MS);
    return () => clearInterval(timer);
  });
  return on;
}

/** A small picture over the scene. Presses go through it. */
function Sprite(props: { readonly name: OfficeArtName; readonly at: Point; readonly on?: boolean; readonly testID?: string }) {
  return (
    <View testID={props.testID} class="pointer-events-none absolute" style={{ ...at(props.at), opacity: props.on === false ? 0.15 : 1 }}>
      <PixelArt name={props.name} />
    </View>
  );
}

/** A name on the picture, centered on `x` and cut to `width`, so that neighbours never cover each other. */
function Tag(props: { readonly x: number; readonly y: number; readonly width: number; readonly text: string; readonly variant?: BadgeVariant }) {
  return (
    <View class="pointer-events-none absolute items-center" style={{ left: props.x - props.width / 2, top: props.y, width: props.width }}>
      <Badge overPicture class="self-center" variant={props.variant ?? "outline"}>{fitBadge(props.text, props.width)}</Badge>
    </View>
  );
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

interface PlacedRoom {
  readonly id: string;
  readonly rect: PictureRect;
  readonly label: string;
  /** The name for a screen reader: whole, with the repository. */
  readonly name: string;
  readonly variant: BadgeVariant;
  readonly waiting: boolean;
  /** Running workers without a desk in the picture. */
  readonly hidden: number;
  readonly signs: readonly { readonly name: "sign" | "bug"; readonly at: Point }[];
}

/** The building picture with each floor lit or dark, and each active worker at a desk; and what lies over it. */
export function buildingScene(view: OfficeBuildingView): {
  readonly layers: readonly PixelLayer[];
  readonly rooms: readonly PlacedRoom[];
  /** Lit floors with a wait that no read puts in one of their rooms. */
  readonly lamps: readonly { readonly id: string; readonly at: Point }[];
} {
  const layers: PixelLayer[] = [{ name: "building", x: 0, y: 0 }];
  const rooms: PlacedRoom[] = [];
  const lamps: { id: string; at: Point }[] = [];
  // The building picture has sample workers on its floors, so a floor without a repository is painted dark too.
  for (let index = view.floors.length; index < BUILDING_FLOORS; index++) {
    const { floor } = floorPlan(index, 0);
    layers.push({ name: "floor-dark", x: floor.x, y: floor.y });
  }
  for (const [index, floor] of view.floors.entries()) {
    const plan = floorPlan(index, floor.rooms.length);
    layers.push({ name: floor.state === "lit" ? "floor-lit" : "floor-dark", x: plan.floor.x, y: plan.floor.y });
    if (floor.state === "idle") layers.push({ name: "asleep", x: plan.floor.x + BUILDING_CARROT.x, y: plan.floor.y + BUILDING_CARROT.y });
    if (plan.wall !== null) layers.push({ name: "wall", ...plan.wall });
    if (floor.rooms.length === 0) {
      const words = floorWords(floor.state);
      const name = words === "" ? floor.repository : `${floor.repository} · ${words}`;
      rooms.push({
        id: floor.id, rect: plan.floor, label: name, name, variant: floor.waiting ? "warning" : "ghost", waiting: floor.waiting,
        hidden: 0, signs: [],
      });
      continue;
    }
    if (floor.waiting) lamps.push({ id: floor.id, at: plus(plan.floor, BUILDING_FLOOR_LAMP) });
    for (const [slot, room] of floor.rooms.entries()) {
      const rect = plan.rooms[slot]!;
      const desks = buildingDesks(rect);
      const drawn = room.workers.filter(worker => worker.family !== null).slice(0, desks.length);
      const signs: { name: "sign" | "bug"; at: Point }[] = [];
      drawn.forEach((worker, place) => {
        const desk = desks[place]!;
        layers.push({ name: BUILDING_DESK[worker.family!], x: desk.x, y: desk.y, clip: rect });
        if (worker.state === "waiting") signs.push({ name: "sign", at: plus(desk, BUILDING_DESK_SIGN) });
        if (worker.state === "stuck") signs.push({ name: "bug", at: plus(desk, BUILDING_DESK_SIGN) });
      });
      const name = room.title === "" ? floor.repository : `${floor.repository} · ${room.title}`;
      rooms.push({
        id: room.id, rect, label: slot === 0 ? name : room.title, name, variant: room.waiting ? "warning" : "outline",
        waiting: room.waiting, hidden: room.workers.length - drawn.length, signs,
      });
    }
  }
  return { layers, rooms, lamps };
}

export interface OfficeBuildingActions {
  readonly onOpenRoom?: (roomId: string) => void;
  /** Whether a room has a view to open. A room without one shows its name only. */
  readonly canOpen?: (roomId: string) => boolean;
  readonly onOpenWait?: (waitId: string) => void;
}

export function OfficeBuilding(props: { readonly view: OfficeBuildingView } & OfficeBuildingActions) {
  const view = () => props.view;
  const size = pixelArtSize("building");
  const lamp = pixelArtSize("room-lamp");
  const scene = computed(() => buildingScene(view()));
  const blink = createBlink();
  // A partial count is "3+", and a partial zero says nothing.
  const count = (known: number, partial: boolean) => (partial ? (known > 0 ? `${known}+` : null) : String(known));
  const waiting = () => count(view().waiting ?? view().queue.length, view().waiting === null);
  const opens = (id: string) => props.onOpenRoom !== undefined && (props.canOpen?.(id) ?? true);
  return (
    <View testID="office-building" class="gap-4">
      <View class="flex-row flex-wrap items-center gap-2">
        <If when={waiting()}>{known => <Badge variant="warning">{t("console.office.waits", { count: known() })}</Badge>}</If>
        <If when={count(view().busy, view().partial)}>{known => (
          <Badge variant="secondary">{t("console.office.busy", { count: known() })}</Badge>
        )}</If>
        <If when={count(view().stuck, view().partial)}>{known => (
          <Badge variant={view().stuck > 0 ? "danger" : "ghost"}>{t("console.office.stuck", { count: known() })}</Badge>
        )}</If>
        <View class="flex-1" />
        <If when={view().updated}>{updated => (
          <Text class="text-xs text-muted-foreground">{t("console.office.updated", { time: updated() })}</Text>
        )}</If>
      </View>
      <View class="flex-row flex-wrap gap-4 items-start">
        <View class="gap-2" style={{ width: size.width }}>
          <View class="relative" style={{ width: size.width, height: size.height }}>
            <PixelScene width={size.width} height={size.height} layers={scene().layers} testID="office-building-art" />
            <Each of={scene().rooms} key={room => room.id}>
              {room => (
                <View class="absolute" style={at(room().rect)}>
                  <Each of={room().signs.map((sign, index) => ({ ...sign, index }))} key={sign => sign.index}>
                    {sign => (
                      <Sprite
                        name={sign().name} on={sign().name === "bug" || blink()}
                        at={{ x: sign().at.x - room().rect.x, y: sign().at.y - room().rect.y }}
                      />
                    )}
                  </Each>
                  <If when={room().waiting}>
                    <Sprite
                      name="room-lamp" testID={`office-lamp-${room().id}`} on={blink()}
                      at={{ x: room().rect.width - lamp.width, y: room().rect.height - 36 }}
                    />
                  </If>
                  <View class="pointer-events-none absolute" style={{ left: 4, top: -10 }}>
                    <Badge overPicture variant={room().variant}>{fitBadge(room().label, room().rect.width - 8)}</Badge>
                  </View>
                  <If when={room().hidden > 0}>
                    <View class="pointer-events-none absolute" style={{ right: 14, bottom: 4 }}>
                      <Badge overPicture variant="outline">{`+${room().hidden}`}</Badge>
                    </View>
                  </If>
                  <If when={opens(room().id)}>
                    <Button
                      testID={`office-room-${room().id}`} variant="overlay" size="icon" class="size-full"
                      accessibilityLabel={room().waiting ? `${room().name} · ${t("console.office.desk.waiting")}` : room().name}
                      onPress={() => props.onOpenRoom?.(room().id)}
                    />
                  </If>
                </View>
              )}
            </Each>
            <Each of={scene().lamps} key={entry => entry.id}>
              {entry => <Sprite name="room-lamp" testID={`office-lamp-${entry().id}`} at={entry().at} on={blink()} />}
            </Each>
            <If when={view().nextCheck}>{time => (
              <Tag
                x={BUILDING_NEXT_CHECK.x + BUILDING_NEXT_CHECK.width / 2} y={BUILDING_NEXT_CHECK.y} width={BUILDING_NEXT_CHECK.width}
                text={t("console.office.nextCheck", { time: time() })}
              />
            )}</If>
          </View>
          <If when={view().more.length > 0}>
            <View class="flex-row flex-wrap gap-1" testID="office-more">
              <Each of={view().more} key={room => room.id}>
                {room => (
                  <Button size="sm" variant="ghost" testID={`office-room-${room().id}`} disabled={!opens(room().id)}
                    onPress={() => props.onOpenRoom?.(room().id)}>
                    {room().waiting ? `${room().label} · ${t("console.office.desk.waiting")}` : room().label}
                  </Button>
                )}
              </Each>
            </View>
          </If>
        </View>
        <Card size="sm" class="flex-1 min-w-60 gap-2" testID="office-queue">
          <CardTitle>{t("console.office.waitsTitle")}</CardTitle>
          <If when={view().waiting === null || view().queue.length === 0}>
            <Text class="text-sm text-muted-foreground">
              {t(view().waiting === null ? "console.waits.unknown" : "console.waits.empty")}
            </Text>
          </If>
          <Each of={view().queue} key={item => item.id}>
            {item => (
              <View class="gap-2">
                <Separator />
                <Button variant="ghost" class="justify-start" testID={`office-wait-${item().id}`} onPress={() => props.onOpenWait?.(item().id)}>
                  <View class="gap-0.5">
                    <Text class="text-sm text-foreground">{item().title}</Text>
                    <Text class="text-xs text-muted-foreground">{item().repository}</Text>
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
  /** Opens the orchestrator window. Resolves to why it did not open, or null. */
  readonly onOpenPane?: () => Promise<string | null>;
  /** The owner pressed a desk. Only this press may read what needs the owner's action. */
  readonly onPickDesk?: (deskId: string) => void;
  /** The inspector says answered only after this resolves `true`. Without it, the choices cannot be pressed. */
  readonly onAnswer?: (deskId: string, choiceId: string) => boolean | Promise<boolean>;
  /** A boss command goes to the orchestrator as an ordinary mailbox message. Returns why it did not, or null. */
  readonly onBoss?: (command: string) => string | null;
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

/** The orchestrator window button. It keeps its state in the room, because the inspector is rebuilt on each new read. */
interface PaneButton {
  readonly opening: Accessor<boolean>;
  readonly problem: Accessor<string | null>;
  readonly open: (() => void) | undefined;
}

function OpenPane(props: { readonly pane: PaneButton; readonly testID: string }) {
  return (
    <If when={props.pane.open !== undefined}>
      <View class="gap-2">
        <Button size="sm" testID={props.testID} disabled={props.pane.opening()} onPress={() => props.pane.open?.()}>
          {t("console.office.openPane")}
        </Button>
        <If when={props.pane.problem()}>{problem => (
          <Text testID="office-pane-problem" class="text-sm text-warning-text">{problem()}</Text>
        )}</If>
      </View>
    </If>
  );
}

/** The rows of a list that has no id of its own. Two rows can say the same. */
const rows = <T extends object>(list: readonly T[]) => list.map((row, index) => ({ row, index }));

function DeskInspector(props: {
  readonly desk: OfficeDesk;
  readonly actions: OfficeRoomActions;
  readonly answers: DeskAnswers;
  readonly pane: PaneButton;
}) {
  const desk = props.desk;
  const badge = DESK_BADGE[desk.state];
  return (
    <View class="gap-3">
      <View class="flex-row items-center gap-3">
        <If when={desk.family}>{family => (
          <WorkerTile family={family()} label={desk.tag} size="md" running={desk.state === "working" || desk.state === "woken"} />
        )}</If>
        <View class="flex-1 gap-0.5">
          <Text class="text-sm font-semibold text-strong">{desk.title}</Text>
          <Text class="text-sm text-foreground">{desk.doing}</Text>
        </View>
        <If when={badge}>{shown => <Badge variant={shown().variant}>{t(shown().key)}</Badge>}</If>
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
              <If when={question().words}>{words => (
                <View class="gap-2">
                  <Text class="text-sm text-foreground">{words()}</Text>
                  <OpenPane pane={props.pane} testID={`office-pane-${desk.id}`} />
                </View>
              )}</If>
            </If>
          </Card>
        );
      }}</If>
      <If when={desk.plan.length > 0}>
        <View class="gap-1" testID="office-plan">
          <Each of={rows(desk.plan)} key={step => step.index}>
            {step => {
              const { mark, text } = step().row;
              return (
                <View class="flex-row items-center gap-2">
                  <Icon name={PLAN_MARK[mark].icon} class={`size-3.5 ${PLAN_MARK[mark].color}`} />
                  <Text class={mark === "later" ? "flex-1 text-sm text-muted-foreground" : "flex-1 text-sm text-foreground"}>{text}</Text>
                </View>
              );
            }}
          </Each>
          <If when={desk.planRead}>{time => (
            <Text class="text-xs text-muted-foreground">{t("console.office.updated", { time: time() })}</Text>
          )}</If>
        </View>
      </If>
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

function ThingInspector(props: { readonly thing: OfficeThing; readonly actions: OfficeRoomActions; readonly pane: PaneButton }) {
  const thing = props.thing;
  return (
    <View class="gap-3">
      <Text class="text-sm font-semibold text-strong">{thing.title}</Text>
      <If when={thing.doing}>{doing => <Text class="text-sm text-foreground">{doing()}</Text>}</If>
      <Each of={rows(thing.facts)} key={fact => fact.index}>
        {fact => (
          <View class="flex-row gap-2">
            <Text class="w-24 text-xs text-muted-foreground">{fact().row.label}</Text>
            <Text class="flex-1 text-xs text-foreground">{fact().row.value}</Text>
          </View>
        )}
      </Each>
      <If when={thing.action === "pane"}>
        <OpenPane pane={props.pane} testID={`office-pane-${thing.id}`} />
      </If>
      <If when={thing.action === "chat" && props.actions.onOpenChat !== undefined}>
        <Button size="sm" variant="outline" testID="office-open-conversation" onPress={() => props.actions.onOpenChat?.(thing.id)}>
          {t("console.office.openChat")}
        </Button>
      </If>
    </View>
  );
}

/** What the owner must see first when the room has more desks than the picture. */
const DESK_RANK: Readonly<Record<OfficeDeskState, number>> = { waiting: 0, stuck: 1, working: 2, woken: 2, resting: 3 };

/** The desks in the picture and the ones named under it. The picture keeps the room's own order, so nobody changes seats for a new state. */
export function seatDesks(desks: readonly OfficeDesk[]): { readonly drawn: readonly OfficeDesk[]; readonly named: readonly OfficeDesk[] } {
  const first = new Set([...desks].sort((left, right) => DESK_RANK[left.state] - DESK_RANK[right.state])
    .slice(0, ROOM_DESKS.length).map(desk => desk.id));
  return { drawn: desks.filter(desk => first.has(desk.id)), named: desks.filter(desk => !first.has(desk.id)) };
}

const deskLabel = (desk: OfficeDesk) => {
  const badge = DESK_BADGE[desk.state];
  return [desk.tag, ...(badge === null ? [] : [t(badge.key)]), desk.doing].join(" · ");
};

/** A worker who stands or leads: the picture of its family, and the name below. */
function Person(props: {
  readonly person: OfficePerson;
  readonly place: Point;
  readonly sprite: OfficeArtName | null;
  readonly tagY: number;
  /** How much lower the picture stands than the tag expects: a desk sprite has no legs. */
  readonly drop?: number;
}): JSX.Element {
  return (
    <View class="pointer-events-none absolute" style={at(props.place)}>
      <If when={props.sprite}>{name => <Sprite name={name()} at={{ x: 0, y: props.drop ?? 0 }} />}</If>
      <Tag x={13} y={props.tagY} width={170} text={props.person.tag} variant={props.person.stuck ? "danger" : "outline"} />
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
  const opening = signal(false);
  const problem = signal<string | null>(null);
  const pane: PaneButton = {
    opening,
    problem,
    open: props.onOpenPane === undefined ? undefined : () => {
      if (opening()) return;
      opening.set(true);
      problem.set(null);
      void props.onOpenPane!().then(reason => problem.set(reason), () => problem.set(t("home.open.unknown")))
        .then(() => opening.set(false));
    },
  };
  const bossProblem = signal<string | null>(null);
  const seated = computed(() => seatDesks(view().desks));
  const desks = computed(() => seated().drawn);
  const things = computed(() => new Map(view().things.map(thing => [thing.id, thing])));
  // The room opens on what needs the owner first.
  const opensOn = [...desks()].sort((left, right) => DESK_RANK[left.state] - DESK_RANK[right.state])[0];
  const picked = signal<string>(opensOn ? `desk:${opensOn.id}` : "orchestrator");
  const pick = (key: string) => {
    problem.set(null);
    picked.set(key);
  };
  const pickDesk = (id: string) => {
    pick(`desk:${id}`);
    props.onPickDesk?.(id);
  };
  const selection = computed<Selection | null>(() => {
    const key = picked();
    if (key.startsWith("desk:")) {
      const desk = view().desks.find(row => `desk:${row.id}` === key);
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
  const selected = (key: string) => {
    const shown = selection();
    return shown !== null && key === ("desk" in shown ? `desk:${shown.desk.id}` : shown.thing.id);
  };
  const size = pixelArtSize("room");
  const blink = createBlink();
  const calls = () => (view().waiting ?? 0) > 0 || things().has("door");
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
          <Badge variant="warning" class="self-center">{t("console.office.waits", { count: view().waiting! })}</Badge>
        </If>
        <View class="flex-1" />
        <Each of={BOSS} key={command => command.id}>
          {command => (
            <Button size="sm" variant="outline" testID={`office-boss-${command().id}`}
              disabled={props.onBoss === undefined || !(props.canBoss?.(command().id) ?? true)}
              onPress={() => bossProblem.set(props.onBoss?.(command().id) ?? null)}>
              {t(command().key)}
            </Button>
          )}
        </Each>
      </View>
      <If when={bossProblem()}>{reason => <Text testID="office-boss-problem" class="text-sm text-warning-text">{reason()}</Text>}</If>
      <View class="flex-row flex-wrap gap-4 items-start">
        <View class="gap-2" style={{ width: size.width }}>
          <View class="relative" style={{ width: size.width, height: size.height }}>
            <PixelArt name="room" testID="office-room-art" />
            <If when={calls()}>
              <Sprite name="door-lamp" testID="office-door-lamp" at={ROOM_SIGNS.doorLamp} on={blink()} />
              <Sprite name="boss" testID="office-boss" at={ROOM_SIGNS.boss} />
            </If>
            <If when={things().has("phone")}>
              <Sprite name="ring" testID="office-phone-ring" at={ROOM_SIGNS.ring} on={blink()} />
            </If>
            <If when={view().orchestrator}>{person => (
              <Person person={person()} place={ROOM_ORCHESTRATOR.worker} tagY={56}
                sprite={person().family === null ? null : person().family === "claude" ? "claude-headset" : SPRITE[person().family!]} />
            )}</If>
            <If when={view().gatekeeper}>{person => (
              <Person person={person()} place={ROOM_GATEKEEPER.worker} tagY={-22} drop={person().family === "agy" ? 0 : ROOM_GATEKEEPER.drop}
                sprite={person().family === null ? null : person().family === "agy" ? "cat-standing" : SPRITE[person().family!]} />
            )}</If>
            <Each of={desks()} key={desk => desk.id}>
              {(desk, index) => {
                const corner = () => ROOM_DESK_CORNERS[index()]!;
                const worker = () => ROOM_DESKS[index()]!.worker;
                const state = () => desk().state;
                return (
                  <View class="pointer-events-none absolute" style={{ left: 0, top: 0, width: size.width, height: size.height }}>
                    <If when={desk().family}>{family => <Sprite name={SPRITE[family()]} at={worker()} />}</If>
                    <If when={state() !== "stuck" && state() !== "resting"}>
                      <Sprite name="lamp-on" testID={`office-desk-lamp-${desk().id}`} at={plus(corner(), DESK_SIGNS.lamp)} />
                    </If>
                    <If when={state() === "waiting"}>
                      <Sprite name="sign" testID={`office-desk-sign-${desk().id}`} at={plus(corner(), DESK_SIGNS.question)} on={blink()} />
                    </If>
                    <If when={state() === "stuck"}>
                      <If when={corner().monitor}>
                        <Sprite name="alert-dot" at={plus(corner(), DESK_SIGNS.alert)} />
                      </If>
                      <Sprite name="bug" testID={`office-desk-bug-${desk().id}`} at={plus(corner(), DESK_SIGNS.bug)} />
                    </If>
                    <Tag x={worker().x + 13} y={worker().y + 46} width={116} text={desk().tag}
                      variant={DESK_BADGE[state()]?.variant ?? "outline"} />
                  </View>
                );
              }}
            </Each>
            <If when={things().has("mailbox")}>
              <View class="pointer-events-none absolute" style={at(ROOM_SIGNS.unread)}>
                <Badge overPicture variant="warning">{String(view().unread ?? "")}</Badge>
              </View>
            </If>
            <Each of={desks()} key={desk => `hit:${desk.id}`}>
              {(desk, index) => (
                <Hit
                  rect={ROOM_DESKS[index()]!.hit} testID={`office-desk-${desk().id}`} label={deskLabel(desk())}
                  selected={selected(`desk:${desk().id}`)} onPress={() => pickDesk(desk().id)}
                />
              )}
            </Each>
            <If when={things().get("orchestrator")}>{orch => (
              <Hit rect={ROOM_ORCHESTRATOR.hit} testID="office-thing-orchestrator" label={orch().title}
                selected={selected("orchestrator")} onPress={() => pick("orchestrator")} />
            )}</If>
            <If when={things().get("gatekeeper")}>{gate => (
              <Hit rect={ROOM_GATEKEEPER.hit} testID="office-thing-gatekeeper" label={gate().title}
                selected={selected("gatekeeper")} onPress={() => pick("gatekeeper")} />
            )}</If>
            <Each of={thingHits()} key={hit => hit.id}>
              {hit => (
                <Hit rect={hit().rect} testID={`office-thing-${hit().id}`} label={hit().label}
                  selected={selected(hit().id)} onPress={() => pick(hit().id)} />
              )}
            </Each>
          </View>
          <If when={seated().named.length > 0}>
            <View class="flex-row flex-wrap gap-1" testID="office-more-desks">
              <Each of={seated().named} key={desk => desk.id}>
                {desk => (
                  <Button size="sm" variant="ghost" testID={`office-desk-${desk().id}`} selected={selected(`desk:${desk().id}`)}
                    accessibilityLabel={deskLabel(desk())} onPress={() => pickDesk(desk().id)}>
                    {desk().tag}
                  </Button>
                )}
              </Each>
            </View>
          </If>
        </View>
        <Card size="sm" class="flex-1 min-w-72 gap-3" testID="office-inspector">
          {/* Keyed by what it shows, so a new pick or a new read builds a fresh inspector; answers live with the room. */}
          <Each of={inspected()} key={entry => entry.key}>
            {entry => {
              const s = entry().selection;
              return "desk" in s
                ? <DeskInspector desk={s.desk} actions={props} answers={answers} pane={pane} />
                : <ThingInspector thing={s.thing} actions={props} pane={pane} />;
            }}
          </Each>
        </Card>
      </View>
    </View>
  );
}
