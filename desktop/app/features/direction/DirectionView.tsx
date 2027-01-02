import { Diagram, type Connection, type DiagramNode } from "dev-ui";
import { computed, effect, openUrl, Scroll, signal, Text, untracked, View } from "nsh";
import type { DirectionChoiceInput, DirectionSnapshotV1 } from "@rh/core/operator/direction";
import { FEATURE_LABEL_PREFIX } from "@rh/core/operator/feature-tree-view";
import { GOAL, readBoardText, type BoardEntry, type DirectionBoard } from "@rh/core/operator/whiteboard";
import { CodeText } from "../../components/CodeText";
import { ExternalLink } from "../../components/ExternalLink";
import { t, type OperatorMessageKey } from "../../i18n";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  cn,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Icon,
  Markdown,
  Popover,
  ResizablePanel,
  ResizablePanelGroup,
  Spinner,
  Tabs,
  TabsList,
  TabsTrigger,
  type BadgeVariant,
} from "../../ui";
import type { EntryPlan } from "../architecture/architecture-plan";
import { createFeatureTree, fetchFeatureTree, type FeatureTreeRead, type FeatureTreeReader } from "../feature-tree/feature-tree-api";
import { FeatureTotals, FeatureTreeView } from "../feature-tree/FeatureTreeView";
import { GOAL_BOX } from "../feature-tree/tree-layout";
import { BoardChoices } from "./BoardChoices";
import { boardChanges, hasChanges, readSeen, writeSeen, type BoardChanges, type EntryChange } from "./board-changes";
import { entriesToCheck, layoutBoard, looseEntries, markedBoxes, openedAt, pathTo, type PlacedBoard, type Sides } from "./board-layout";
import { DOT_LINE, dotSize, hasHead, measureBoard } from "./board-measure";
import { readPanelWidth, writePanelWidth } from "../../components/panel-width";
import { readSides, writeSides } from "./board-sides";
import { chooseDirection, fetchDirection, type DirectionChooser, type DirectionRead, type DirectionReader } from "./direction-api";
import { MemoPaper } from "./MemoPaper";
import { PmChatPanel, PmChatToggle } from "./PmChat";
import { githubWorkKey, type WorkFacts } from "./pm-results";
import { pmChatText, type PmChat, type PmChatPorts } from "./pm-chat-api";
import { ProjectPmScope, type ProjectPmConversation } from "./PmChatScope";

const REFRESH_MS = 60_000;
const PENDING_RETRY_MS = 1_000;
/** GitHub answers every few minutes. After this time without an answer, the page says when it was. */
const QUIET_MS = 15 * 60_000;

const isQuiet = ({ collected_at }: DirectionSnapshotV1) => Date.now() - Date.parse(collected_at) > QUIET_MS;

/** What the page draws of a snapshot. The time of the last answer counts only while the page names it. */
const shownParts = (snapshot: DirectionSnapshotV1) => JSON.stringify([snapshot.issue, snapshot.local, isQuiet(snapshot) ? snapshot.collected_at : null]);

/** The one line about GitHub: what waits for it, or when it answered last, or when the board changed. */
function syncText(snapshot: DirectionSnapshotV1): string {
  if ((snapshot.local?.waiting ?? 0) > 0) return t("direction.waiting");
  if (isQuiet(snapshot)) return t("direction.synced", { time: new Date(snapshot.collected_at).toLocaleString() });
  return t("direction.updated", { time: new Date(snapshot.issue.updated_at).toLocaleString() });
}

type StandingKey = "owner" | "pm" | "assumed" | "open";

const standingKey = (entry: BoardEntry): StandingKey => entry.decidedBy ?? (entry.standing === "open" ? "open" : "assumed");
const standingText = (entry: BoardEntry) => t(`direction.standing.${standingKey(entry)}` as OperatorMessageKey);

/** The width from which the graph and the conversation stand beside each other. Below it the conversation lies over the graph. */
const ROOM_FOR_BOTH = 1000;
const CHAT_WIDTH_KEY = "repo-harness:whiteboard-chat-width";
const CHAT_WIDTH = 384;

type Shown = "graph" | "rest" | "text";
type Page = "board" | "features";

interface Drawing extends PlacedBoard {
  readonly board: DirectionBoard;
  /** The open branch from the goal down. */
  readonly open: readonly string[];
}

/** The board of the text, or the fault that prevents a drawing. */
function read(text: string): DirectionBoard | string {
  try {
    return readBoardText(text);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

interface BoardNode extends DiagramNode {
  /** Null for the goal. */
  readonly entry: BoardEntry | null;
  readonly depth: number;
  readonly open: boolean;
  /** What hangs on the entry, one dot for each. */
  readonly dots: readonly { readonly id: string; readonly size: number; readonly standing: BoardEntry["standing"] }[];
}

const headOf = (entry: BoardEntry, changed: boolean) =>
  [entry.id, standingText(entry), ...(changed ? [t("direction.changed")] : [])].join(" · ");

function NodeBox(props: {
  readonly node: BoardNode;
  readonly small: boolean;
  readonly selected: boolean;
  readonly changed: boolean;
  /** Something changed in the closed branch of this box. */
  readonly changedBelow: boolean;
  /** The PM replaced a choice of the owner here, or in the closed branch of this box. */
  readonly replaced: boolean;
  /** The current work is here, or in the closed branch of this box. */
  readonly now: boolean;
}) {
  const entry = () => props.node.entry;
  const standing = () => entry()?.standing;
  const first = () => props.node.depth === 1;
  const marked = () => props.selected || props.node.open;
  const mark = () => props.replaced || props.changedBelow || (props.changed && first());
  const head = () => {
    const own = entry();
    if (own === null) return !props.small ? t("direction.goal") : props.now ? t("direction.now") : null;
    if (!hasHead(own, props.node.depth, props.now)) return null;
    const words = first() && own.standing === "decided" ? [] : [headOf(own, props.changed)];
    return [...(props.now ? [t("direction.now")] : []), ...words].join(" · ");
  };
  return (
    <View
      class={cn(
        "flex-1 justify-center px-3",
        first() ? "rounded-3xl items-center" : "rounded-md",
        props.node.open ? "bg-rh-accent-tint" : !first() && props.node.dots.length > 0 ? "bg-recessed" : "bg-card",
        marked() || entry() === null ? "border-2 border-primary" : first() ? "border-2 border-foreground" : "border border-border",
        !marked() && standing() === "assumed" && "border-dashed border-warning",
        !marked() && standing() === "open" && "border-info",
        !marked() && props.now && "border-2 border-success",
      )}
    >
      <If when={head()}>
        {(text) => (
          <Text
            class={cn(
              "text-xs line-clamp-1",
              mark() && "pr-4",
              props.now ? "text-success-text" : standing() === "assumed" ? "text-warning-text" : standing() === "open" ? "text-info-text" : "text-muted-foreground",
            )}
          >
            {text()}
          </Text>
        )}
      </If>
      <Text
        class={cn(
          "text-sm text-strong",
          entry() !== null && "font-medium line-clamp-2",
          (first() || (entry() === null && props.small)) && "text-center font-semibold",
        )}
      >
        {entry() === null && props.small ? t("direction.goal") : props.node.title}
      </Text>
      <If when={props.node.dots.length > 0}>
        <View class="flex-row items-center justify-center gap-1.5 overflow-hidden" style={{ height: DOT_LINE }}>
          <Each of={props.node.dots} key={(dot) => dot.id}>
            {(dot) => (
              <View
                class={cn(
                  "shrink-0 rounded-full",
                  dot().standing === "decided" ? "bg-foreground" : dot().standing === "assumed" ? "border-2 border-warning" : "border-2 border-info",
                )}
                style={{ width: dot().size, height: dot().size }}
              />
            )}
          </Each>
        </View>
      </If>
      <If when={mark()}>
        <View
          testID={`direction-mark-${props.node.id}`}
          class={cn("absolute right-3 top-2 size-2 rounded-full", props.replaced ? "bg-destructive" : "bg-info")}
        />
      </If>
    </View>
  );
}

function BoardCanvas(props: {
  readonly fitKey: string;
  readonly drawing: Drawing;
  readonly selected: string | null;
  /** The boxes that the next message to the PM points at. */
  readonly quoted: readonly string[];
  readonly changed: ReadonlySet<string>;
  readonly onPress: (id: string) => void;
  readonly onSurface: () => void;
}) {
  const below = (id: string) => props.drawing.board.entries.filter((entry) => entry.parent === id);
  // The keyboard goes through the boxes in text order.
  const nodes = computed((): BoardNode[] => {
    const { board, boxes, open } = props.drawing;
    return [
      {
        id: GOAL, entry: null, depth: 0, open: false, dots: [], title: board.goal.sentence, ...boxes.get(GOAL)!,
        accessibilityLabel: `${t("direction.goal")}: ${board.goal.sentence}`,
      },
      ...board.entries.flatMap((entry): BoardNode[] => {
        const box = boxes.get(entry.id);
        return box === undefined ? [] : [{
          id: entry.id, entry, title: entry.title, ...box, depth: pathTo(board, entry.id).length, open: open.includes(entry.id),
          dots: below(entry.id).map(({ id, standing }) => ({ id, standing, size: dotSize(below(id).length) })),
          accessibilityLabel: `${entry.id}, ${entry.title}, ${standingText(entry)}`,
        }];
      }),
    ];
  });
  const marks = computed(() => {
    const { board } = props.drawing;
    return {
      now: markedBoxes(props.drawing, board.now),
      replaced: markedBoxes(props.drawing, board.entries.flatMap((entry) => (entry.replacesOwner ? [entry.id] : []))),
    };
  });
  /** The boxes above a change, so that a closed branch still says that something in it changed. */
  const hidden = computed(() => new Set([
    ...[...props.changed].flatMap((id) => pathTo(props.drawing.board, id).slice(0, -1)),
    ...(markedBoxes(props.drawing, props.changed).has(GOAL) ? [GOAL] : []),
  ]));
  const edges = computed(() => {
    const assumed = new Set(props.drawing.board.entries.filter((entry) => entry.standing === "assumed").map((entry) => entry.id));
    return props.drawing.edges.map((edge): Connection => ({
      ...edge,
      arrows: "none",
      dashed: assumed.has(edge.to),
      active: props.drawing.open.includes(edge.to) || edge.to === props.selected,
      ...(marks().now.has(edge.to) ? { tone: "success" as const } : {}),
      // A line to the goal is as strong as what stands behind it.
      ...(edge.from === GOAL ? { width: Math.min(6, 1.6 + below(edge.to).length) } : {}),
    }));
  });
  return (
    <View testID="direction-canvas-region" accessibilityLabel={t("direction.canvas")} class="relative min-w-0 flex-1 overflow-hidden">
      <Diagram
        testID="direction-canvas"
        nodes={nodes()}
        edges={edges()}
        selected={props.selected ?? undefined}
        onSelect={props.onPress}
        onSurfacePress={props.onSurface}
        fitKey={props.fitKey}
        wheel="pan"
        labels={{
          zoomIn: t("architecture.map.zoomIn"),
          zoomOut: t("architecture.map.zoomOut"),
          fit: t("architecture.map.fitLabel"),
        }}
        renderNode={(node, { selected }) => (
          <NodeBox
            node={node()}
            small={props.drawing.boxes.get(GOAL)!.width < 100}
            selected={selected() || props.quoted.includes(node().id)}
            changed={props.changed.has(node().id)}
            changedBelow={!node().open && hidden().has(node().id)}
            replaced={marks().replaced.has(node().id)}
            now={marks().now.has(node().id)}
          />
        )}
      />
    </View>
  );
}

function openLink(url: string): void {
  if (url.startsWith("https://")) void openUrl(url).catch(() => {});
}

/** What the board said before, so that the reader can judge a change without the issue's comments. */
function Before(props: { readonly text: string }) {
  return (
    <Text class="text-xs text-muted-foreground">
      {props.text === "" ? t("direction.changes.none") : t("direction.changes.before", { text: props.text })}
    </Text>
  );
}

function ChangedEntry(props: { readonly change: EntryChange; readonly onSelect: (id: string) => void }) {
  const kind = () => (props.change.before === null ? "added" : props.change.after === null ? "removed" : "changed");
  const shown = () => (props.change.after ?? props.change.before)!;
  return (
    <View testID={`direction-change-${props.change.id}`} class="gap-0.5">
      <View class="flex-row items-center gap-1.5">
        <Badge variant={kind() === "removed" ? "warning" : "info"}>{t(`direction.changes.${kind()}` as OperatorMessageKey)}</Badge>
        <If when={props.change.after !== null} else={<Text class="flex-1 text-sm text-foreground">{`${props.change.id} ${shown().title}`}</Text>}>
          <Button size="sm" variant="ghost" class="flex-1 justify-start" onPress={() => props.onSelect(props.change.id)}>
            {`${props.change.id} ${shown().title}`}
          </Button>
        </If>
      </View>
      <If when={props.change.before}>
        {(before) => <Before text={`${standingText(before())} · ${before().title}: ${before().sentence}`} />}
      </If>
    </View>
  );
}

/** The changes since the last look, over the page, so that they take no room from the conversation. */
function Changes(props: {
  /** "unknown" when the last look cannot be read. */
  readonly changes: BoardChanges | "unknown";
  readonly onSelect: (id: string) => void;
  readonly onSeen: () => void;
}) {
  const open = signal(false);
  const known = () => (props.changes === "unknown" ? null : props.changes);
  const count = () => {
    const own = known();
    return own === null ? 0 : own.entries.length + (own.goal === null ? 0 : 1) + (own.order === null ? 0 : 1) + (own.now === null ? 0 : 1);
  };
  const seen = () => {
    open.set(false);
    props.onSeen();
  };
  return (
    <Popover
      testID="direction-changes"
      open={open()}
      onOpenChange={(next) => open.set(next)}
      align="end"
      class="w-96 gap-3 p-4"
      trigger={
        <Button testID="direction-changes-open" size="sm" variant="outline">
          <Text class="text-sm font-medium text-foreground">{t("direction.changes.open")}</Text>
          <If when={count() > 0}><Badge variant="info">{String(count())}</Badge></If>
        </Button>
      }
    >
      <Text class="text-base font-semibold text-strong">{t("direction.changes.title")}</Text>
      <If
        when={known()}
        else={
          <View testID="direction-changes-unknown" class="gap-3">
            <Text class="text-sm text-warning-text">{t("direction.changes.unknown")}</Text>
            <Button size="sm" variant="outline" onPress={seen}>{t("direction.changes.restart")}</Button>
          </View>
        }
      >
        {(own) => (
          <View class="gap-3">
            <Scroll class="max-h-96" contentClass="gap-3">
              <If when={own().goal !== null}>
                <Text class="text-sm text-foreground">{t("direction.changes.goal")}</Text>
                <Before text={own().goal!} />
              </If>
              <If when={own().order !== null}>
                <Text class="text-sm text-foreground">{t("direction.changes.order")}</Text>
                <Before text={own().order!} />
              </If>
              <If when={own().now !== null}>
                <Text class="text-sm text-foreground">{t("direction.changes.now")}</Text>
                <Before text={own().now!} />
              </If>
              <Each of={own().entries} key={(change) => change.id}>
                {(change) => (
                  <ChangedEntry
                    change={change()}
                    onSelect={(id) => {
                      open.set(false);
                      props.onSelect(id);
                    }}
                  />
                )}
              </Each>
            </Scroll>
            <Button testID="direction-seen" size="sm" onPress={seen}>{t("direction.changes.seen")}</Button>
          </View>
        )}
      </If>
    </Popover>
  );
}

/** What waits for the judgement of the owner, so that they need not read the whole board to find it. */
function ToCheck(props: { readonly entries: readonly BoardEntry[]; readonly onSelect: (id: string) => void }) {
  const open = signal(false);
  return (
    <Popover
      testID="direction-check"
      open={open()}
      onOpenChange={(next) => open.set(next)}
      align="end"
      class="w-96 gap-3 p-4"
      trigger={
        <Button testID="direction-check-open" size="sm" variant="outline">
          <Text class="text-sm font-medium text-foreground">{t("direction.check.title")}</Text>
          <Badge variant={props.entries.some((entry) => entry.replacesOwner) ? "danger" : "warning"}>{String(props.entries.length)}</Badge>
        </Button>
      }
    >
      <Scroll class="max-h-96" contentClass="gap-3">
        <Each of={[...props.entries]} key={(entry) => entry.id}>
          {(entry) => (
            <View class="items-start gap-0.5">
              <Badge variant={entry().replacesOwner ? "danger" : "warning"}>
                {t(entry().replacesOwner ? "direction.check.replaced" : "direction.standing.assumed")}
              </Badge>
              <Button
                testID={`direction-check-${entry().id}`}
                size="sm"
                variant="link"
                class="h-auto px-0"
                onPress={() => {
                  open.set(false);
                  props.onSelect(entry().id);
                }}
              >
                {`${entry().id} ${entry().title}`}
              </Button>
              <Markdown markdown={entry().sentence} onLinkPress={openLink} />
            </View>
          )}
        </Each>
      </Scroll>
    </Popover>
  );
}

const EMPTY: Readonly<Record<string, "missing" | "ambiguous">> = {
  board_missing: "missing",
  board_ambiguous: "ambiguous",
};

function Loading() {
  return (
    <View testID="direction-loading" class="flex-row items-center gap-2">
      <Spinner />
      <Text class="text-sm text-muted-foreground">{t("direction.loading")}</Text>
    </View>
  );
}

function Unavailable(props: { readonly reason: string }) {
  const kind = () => EMPTY[props.reason];
  return (
    <If
      when={kind()}
      else={
        <Alert testID="direction-unavailable" variant="destructive">
          <AlertTitle>{t("direction.unavailable.title")}</AlertTitle>
          <AlertDescription>
            <CodeText class="text-sm">
              {t(props.reason === "github_unavailable" || props.reason === "github_unknown"
                ? "direction.unavailable.github"
                : "direction.unavailable.body")}
            </CodeText>
          </AlertDescription>
        </Alert>
      }
    >
      {(name) => (
        <View testID={`direction-${name()}`} class="flex-1">
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Icon name="square-kanban" class="size-5 text-muted-foreground" />
              </EmptyMedia>
              <EmptyTitle>{t(`direction.${name()}.title` as OperatorMessageKey)}</EmptyTitle>
              <EmptyDescription>
                <CodeText class="text-center text-sm text-muted-foreground">
                  {t(`direction.${name()}.body` as OperatorMessageKey)}
                </CodeText>
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </View>
      )}
    </If>
  );
}

/** What the graph cannot show: matters without an outcome, and options that were dropped. */
function Rest(props: { readonly board: DirectionBoard; readonly onSelect: (id: string) => void }) {
  const unsettled = () => props.board.entries.filter((entry) => entry.standing === "open");
  const hasOpen = () => props.board.open !== "" || unsettled().length > 0;
  return (
    <Card size="sm" class="min-h-0 flex-1">
      <Scroll testID="direction-rest" class="flex-1" contentClass="gap-4">
        <If when={!hasOpen() && props.board.earlier === ""}>
          <Text class="text-sm text-muted-foreground">{t("direction.rest.none")}</Text>
        </If>
        <If when={hasOpen()}>
          <View testID="direction-open" class="gap-1.5">
            <Text class="text-base font-semibold text-strong">{t("direction.open")}</Text>
            <Each of={unsettled()} key={(entry) => entry.id}>
              {(entry) => (
                <Button testID={`direction-go-${entry().id}`} size="sm" variant="link" class="self-start px-0" onPress={() => props.onSelect(entry().id)}>
                  {`${entry().id} ${entry().title}`}
                </Button>
              )}
            </Each>
            <If when={props.board.open !== ""}>
              <Markdown markdown={props.board.open} onLinkPress={openLink} />
            </If>
          </View>
        </If>
        <If when={props.board.earlier !== ""}>
          <View testID="direction-earlier" class="gap-1.5">
            <Text class="text-base font-semibold text-strong">{t("direction.earlier")}</Text>
            <Markdown markdown={props.board.earlier} onLinkPress={openLink} />
          </View>
        </If>
      </Scroll>
    </Card>
  );
}

function Pin(props: {
  readonly testID: string;
  readonly head: string;
  readonly text: string;
  /** What takes the memo off the board. Null where nothing has to. */
  readonly end: string | null;
  readonly quoted: boolean;
  readonly onPress: () => void;
}) {
  return (
    <View class="relative">
      <MemoPaper marked={props.quoted} />
      {/* No `Item`: its washes for hover and selection would lie over the paper. */}
      <View
        testID={props.testID}
        role="button"
        accessible
        focusable
        class="min-h-20 gap-0.5 px-4 pb-5 pt-5 focus-visible:ring-2 focus-visible:ring-ring"
        accessibilityState={{ selected: props.quoted }}
        accessibilityLabel={`${props.head}: ${props.text}`}
        onPress={props.onPress}
      >
        <Text class="text-xs text-memo-foreground line-clamp-1">{props.head}</Text>
        <Text class="text-sm font-medium text-memo-foreground line-clamp-3">{props.text}</Text>
        <If when={props.end}>{(end) => <Text class="text-xs text-memo-foreground line-clamp-3">{end()}</Text>}</If>
      </View>
    </View>
  );
}

/** What is not part of the direction yet, pinned at the right of the graph: the entries without a place, then the notes. */
function Pins(props: {
  readonly board: DirectionBoard;
  readonly quoted: readonly string[];
  readonly changed: ReadonlySet<string>;
  readonly onSelect: (id: string) => void;
}) {
  return (
    <Scroll testID="direction-pins" class="w-60 shrink-0" contentClass="gap-2 p-3">
      <Each of={looseEntries(props.board)} key={({ entry }) => entry.id}>
        {(own) => (
          <View style={{ marginLeft: Math.min(own().depth, 4) * 12 }}>
            <Pin
              testID={`direction-pin-${own().entry.id}`}
              head={headOf(own().entry, props.changed.has(own().entry.id))}
              text={own().entry.title}
              end={own().entry.standing !== "open" ? null : own().entry.settles === undefined ? t("direction.settles.none") : t("direction.settles", { text: own().entry.settles! })}
              quoted={props.quoted.includes(own().entry.id)}
              onPress={() => props.onSelect(own().entry.id)}
            />
          </View>
        )}
      </Each>
      <Each of={props.board.notes} key={(note) => note.id}>
        {(note) => (
          <Pin
            testID={`direction-note-${note().id}`}
            head={[t("pm.note"), ...(note().on === null ? [] : [note().on === GOAL ? t("direction.goal") : note().on]), ...(note().when === null ? [] : [note().when])].join(" · ")}
            text={note().text}
            end={null}
            quoted={props.quoted.includes(note().id)}
            onPress={() => props.onSelect(note().id)}
          />
        )}
      </Each>
    </Scroll>
  );
}

function BoardText(props: { readonly text: string }) {
  return (
    <Card size="sm" class="min-h-0 flex-1">
      <Scroll testID="direction-text" class="flex-1">
        <Markdown markdown={props.text} onLinkPress={openLink} />
      </Scroll>
    </Card>
  );
}

/** The whiteboard shows what is not settled, the feature tree what the product does. */
function PageSwitch(props: { readonly page: Page; readonly onPage: (page: Page) => void }) {
  return (
    <View class="flex-row">
      <Tabs value={props.page} onValueChange={(next) => props.onPage(next as Page)}>
        <TabsList testID="direction-page" accessibilityLabel={t("features.view")}>
          <TabsTrigger testID="direction-page-board" value="board">{t("features.view.board")}</TabsTrigger>
          <TabsTrigger testID="direction-page-features" value="features">{t("features.view.features")}</TabsTrigger>
        </TabsList>
      </Tabs>
    </View>
  );
}

function Board(props: {
  readonly page: Page;
  readonly onPage: (page: Page) => void;
  readonly tree: FeatureTreeRead | null;
  readonly snapshot: DirectionSnapshotV1;
  readonly facts: WorkFacts;
  readonly entry: string | null;
  readonly onEntry: (id: string | null) => void;
  readonly onPlan?: (plan: EntryPlan) => void;
  readonly onChoose: (input: DirectionChoiceInput) => Promise<boolean>;
  readonly chat: PmChat;
}) {
  const shown = signal<Shown>("graph");
  const folded = signal(false);
  const room = signal(0);
  const wide = computed(() => room() >= ROOM_FOR_BOTH);
  // A small window begins with the whole graph. There the conversation lies over it, and a press on a box opens it.
  const measure = (width: number) => {
    if (room() === 0 && width > 0 && width < ROOM_FOR_BOTH && selected() === null) folded.set(true);
    room.set(width);
  };
  const chatWidth = signal(CHAT_WIDTH);
  void readPanelWidth(CHAT_WIDTH_KEY, CHAT_WIDTH).then((width) => chatWidth.set(width));
  const chat = props.chat;
  // The sides that the modules had on this computer. Null until they are read, so that no module moves after the first view.
  const sides = signal<{ readonly url: string; readonly kept: Sides } | null>(null);
  effect(() => {
    const { url } = props.snapshot.issue;
    if (untracked(sides)?.url === url) return;
    let ended = false;
    void readSides(url).then((kept) => {
      if (!ended) sides.set({ url, kept });
    });
    return () => {
      ended = true;
    };
  });
  const parsed = computed(() => read(props.snapshot.issue.body));
  const board = () => {
    const now = parsed();
    return typeof now === "string" ? null : now;
  };
  const fault = () => {
    const now = parsed();
    return typeof now === "string" ? now : null;
  };
  const path = signal<readonly string[]>([]);
  const drawn = computed((): Drawing | null => {
    const [now, own] = [board(), sides()];
    if (now === null || own?.url !== props.snapshot.issue.url) return null;
    // A new text can lack the end of the open branch.
    const last = path().findLast((id) => now.entries.some((entry) => entry.id === id));
    const open = last === undefined ? [] : openedAt(now, last);
    return { board: now, open, ...layoutBoard(now, own.kept, open, measureBoard(now, open)) };
  });
  effect(() => {
    const now = drawn();
    if (now === null) return;
    const { url } = props.snapshot.issue;
    const kept = untracked(sides)!.kept;
    if (JSON.stringify(kept) === JSON.stringify(now.sides)) return;
    writeSides(url, now.sides);
    sides.set({ url, kept: now.sides });
  });
  /** Opens the branch of an entry. One that does not hang on the goal stands beside the graph and opens nothing. */
  const reveal = (id: string) => {
    const now = board();
    if (now !== null && (id === GOAL || pathTo(now, id).length > 0)) path.set(openedAt(now, id));
  };
  // The text of the last look. The first look on this computer has nothing to compare, so it becomes the last one.
  const seen = signal<{ readonly url: string; readonly text: string | null } | null>(null);
  effect(() => {
    const { url } = props.snapshot.issue;
    if (drawn() === null || seen()?.url === url) return;
    let ended = false;
    const settle = (text: string | null) => {
      if (!ended) seen.set({ url, text });
    };
    readSeen(url).then(async (text) => {
      if (ended) return;
      const { body } = props.snapshot.issue;
      if (text === null) await writeSeen(url, body);
      settle(text ?? body);
    }).catch(() => settle(null));
    return () => {
      ended = true;
    };
  });
  const markSeen = () => {
    const { url, body } = props.snapshot.issue;
    writeSeen(url, body).then(() => seen.set({ url, text: body }), () => seen.set({ url, text: null }));
  };
  const compared = computed((): BoardChanges | "unknown" | null => {
    const [last, now] = [seen(), drawn()];
    if (last === null || now === null || last.url !== props.snapshot.issue.url) return null;
    if (last.text === null) return "unknown";
    try {
      const changes = boardChanges(readBoardText(last.text), now.board);
      return hasChanges(changes) ? changes : null;
    } catch {
      return "unknown";
    }
  });
  const changes = () => {
    const found = compared();
    return found === "unknown" ? null : found;
  };
  const changed = computed((): ReadonlySet<string> => new Set(changes()?.entries.map((change) => change.id)));
  // An entry that left the board is no selection.
  const selected = computed(() => {
    const id = props.entry;
    return id !== null && (id === GOAL ? drawn() !== null : drawn()?.board.entries.some((entry) => entry.id === id)) ? id : null;
  });
  /** Points at an entry. The boxes above it, which the reader pressed on the way, cover more than that, so they leave. */
  const point = (id: string) => {
    const now = board();
    if (now !== null) for (const above of pathTo(now, id).slice(0, -1)) chat.unquote(above);
    chat.quote(id);
    folded.set(false);
  };
  // Every selection points at its entry, also the one that the page address brings.
  effect(() => {
    const id = selected();
    if (id === null) return;
    untracked(() => {
      reveal(id);
      point(id);
    });
  });
  /** A press points at a box and opens it. A second press closes it. */
  const press = (id: string) => {
    const open = drawn()?.open ?? [];
    if (id === selected() && open.includes(id)) path.set(open.slice(0, open.indexOf(id)));
    else select(id);
  };
  const select = (id: string | null) => {
    if (id === null && pmChatText(chat.draft()) === "" && chat.goalDraft() === null) chat.clearQuotes();
    if (id !== null) {
      shown.set("graph");
      reveal(id);
    }
    // A note is no box of the graph, so the page address does not hold it.
    const note = drawn()?.board.notes.some((each) => each.id === id) ?? false;
    props.onEntry(note ? null : id);
    if (note) point(id!);
  };
  const onBoard = () => props.page === "board";
  const quotedBoxes = () => chat.quotes().map((id) => (id === GOAL ? GOAL_BOX : id.startsWith(FEATURE_LABEL_PREFIX) ? id.slice(FEATURE_LABEL_PREFIX.length) : ""));
  const quoteBox = (box: string) => {
    const id = box === GOAL_BOX ? GOAL : `${FEATURE_LABEL_PREFIX}${box}`;
    if (chat.quotes().includes(id)) return chat.unquote(id);
    chat.quote(id);
    folded.set(false);
  };
  const content = () => (
    <>
      {/* The buttons keep their place at the right while the row before them wraps. */}
      <View class="flex-row items-start gap-3">
        <View class="min-w-0 flex-1 flex-row flex-wrap items-center gap-x-3 gap-y-2">
        <PageSwitch page={props.page} onPage={props.onPage} />
        <If when={!onBoard()}><FeatureTotals tree={props.tree} /></If>
        <If when={onBoard() ? drawn() : null}>
          <View class="flex-row">
            <Tabs value={shown()} onValueChange={(next) => shown.set(next as Shown)}>
              <TabsList testID="direction-shown" accessibilityLabel={t("direction.shown")}>
                <TabsTrigger testID="direction-shown-graph" value="graph">{t("direction.shown.graph")}</TabsTrigger>
                <TabsTrigger testID="direction-shown-rest" value="rest">{t("direction.shown.rest")}</TabsTrigger>
                <TabsTrigger testID="direction-shown-text" value="text">{t("direction.shown.text")}</TabsTrigger>
              </TabsList>
            </Tabs>
          </View>
        </If>
        <If when={onBoard()}>
          <Text testID="direction-sync" class="text-xs text-muted-foreground">{syncText(props.snapshot)}</Text>
          <View>
            <ExternalLink
              testID="direction-issue"
              href={props.snapshot.issue.url}
              label={t("direction.issue", { number: props.snapshot.issue.number })}
            />
          </View>
        </If>
        </View>
        <View class="shrink-0 flex-row items-center gap-2">
          <If when={onBoard() && (props.snapshot.local?.choices.length ?? 0) > 0 ? props.snapshot.local : null}>
            {(own) => <BoardChoices choices={own().choices} onChoose={props.onChoose} />}
          </If>
          <If when={onBoard() && board() !== null && entriesToCheck(board()!).length > 0 ? board() : null}>
            {(own) => <ToCheck entries={entriesToCheck(own())} onSelect={select} />}
          </If>
          <If when={onBoard() ? compared() : null}>
            {(own) => <Changes changes={own()} onSelect={select} onSeen={markSeen} />}
          </If>
          <If when={wide() || folded()}>
            <PmChatToggle onPress={() => folded.set(!folded())} />
          </If>
        </View>
      </View>
      <If
        when={onBoard()}
        else={
          <FeatureTreeView tree={props.tree} goal={drawn()?.board.goal.sentence ?? null} quoted={quotedBoxes()} onQuote={quoteBox} />
        }
      >
        <If when={drawn()?.board.order}>
          {(order) => (
            <View testID="direction-order">
              <Markdown markdown={`${t("direction.order")}: ${order()}`} onLinkPress={openLink} />
            </View>
          )}
        </If>
        <If when={fault()}>
          {(why) => (
            <Alert testID="direction-broken" variant="warning">
              <AlertTitle>{t("direction.broken.title")}</AlertTitle>
              <AlertDescription>
                <Text class="font-mono text-xs text-foreground">{why()}</Text>
              </AlertDescription>
            </Alert>
          )}
        </If>
        <If when={(drawn()?.board.graphFaults.length ?? 0) > 0}>
          <Alert testID="direction-differs" variant="warning">
            <AlertTitle>{t("direction.differs.title")}</AlertTitle>
            <AlertDescription>
              {t("direction.differs.body", { places: drawn()?.board.graphFaults.join(", ") ?? "" })}
            </AlertDescription>
          </Alert>
        </If>
        <If when={fault() !== null || (drawn() !== null && shown() === "text")}>
          <BoardText text={props.snapshot.issue.body} />
        </If>
        <If when={shown() === "rest" ? drawn() : null}>
          {(now) => <Rest board={now().board} onSelect={select} />}
        </If>
        <If when={shown() === "graph" ? drawn() : null}>
          {(now) => (
            <View class="min-h-64 flex-1 flex-row overflow-hidden rounded-md border border-border">
              <BoardCanvas
                fitKey={JSON.stringify([props.snapshot.issue.url, now().open])}
                drawing={now()}
                selected={selected()}
                quoted={chat.quotes()}
                changed={changed()}
                onPress={press}
                onSurface={() => select(null)}
              />
              <If when={now().board.notes.length > 0 || now().board.entries.some((entry) => entry.parent === null)}>
                <Pins board={now().board} quoted={chat.quotes()} changed={changed()} onSelect={select} />
              </If>
            </View>
          )}
        </If>
      </If>
    </>
  );
  const conversation = () => (
    <PmChatPanel
      chat={chat}
      board={board()}
      tree={props.tree}
      selected={selected()}
      onSelect={select}
      onPlan={props.onPlan}
      facts={(result) => result.kind === "issue" && result.key === githubWorkKey(props.snapshot.issue.url) ? { title: t("board.map.whiteboard"), board: true } : props.facts(result)}
      onFold={wide() ? undefined : () => folded.set(true)}
    />
  );
  return (
    <View class="relative min-h-0 flex-1" onLayout={({ bounds }) => measure(bounds.size.width)}>
      <If when={room() > 0}>
        <If
          when={wide()}
          else={
            <>
              {/* The tree draws fewer columns in a narrow room, so it stays clear of the panel that covers the whiteboard. */}
              <View class={cn("min-h-0 min-w-0 flex-1 gap-3", !onBoard() && !folded() && "pr-96")}>{content()}</View>
              <If when={!folded()}>
                <View class="absolute inset-y-0 right-0 min-h-0 w-96 border-l border-border bg-background pl-4 shadow-lg">{conversation()}</View>
              </If>
            </>
          }
        >
          <ResizablePanelGroup
            testID="direction-panels"
            withHandle
            handleTestID="direction-resize"
            handleAccessibilityLabel={t("pm.resize")}
            class="min-h-0 flex-1"
          >
            <ResizablePanel minSize={520} class={cn("min-h-0 gap-3", !folded() && "pr-4")}>{content()}</ResizablePanel>
            <ResizablePanel
              fixed
              visible={!folded()}
              size={chatWidth()}
              minSize={300}
              maxSize={720}
              class="min-h-0 pl-4"
              onResize={({ size }) => {
                chatWidth.set(size);
                writePanelWidth(CHAT_WIDTH_KEY, size);
              }}
            >
              {conversation()}
            </ResizablePanel>
          </ResizablePanelGroup>
        </If>
      </If>
    </View>
  );
}

/**
 * The whiteboard of one repository beside the conversation with its PM. The first glance gives modules, titles and
 * standings; a press points at an entry with its sentence and its source. The owner changes the goal here, and the PM
 * changes everything else.
 */
interface DirectionViewProps {
  readonly origin: string | null;
  readonly repositoryId: string;
  readonly refreshGeneration: number;
  readonly read?: DirectionReader;
  readonly readTree?: FeatureTreeReader;
  readonly choose?: DirectionChooser;
  readonly chatPorts?: (origin: string, repositoryId: string) => PmChatPorts;
  /** The selected entry. The page address holds it, so the way back from the map finds it again. */
  readonly entry: string | null;
  readonly onEntry: (id: string | null) => void;
  /** Shows the places of an entry on the architecture map. */
  readonly onPlan?: (plan: EntryPlan) => void;
  /** What the app knows about the work of the project, for the results of an answer. */
  readonly facts?: WorkFacts;
}
const NO_FACTS: WorkFacts = () => null;
export function DirectionView(props: DirectionViewProps) {
  const page = signal<Page>("board");
  return <If when={props.origin}>
    {(origin)=><ProjectPmScope origin={origin()} repositoryId={props.repositoryId} ports={props.chatPorts}
      render={pm=><DirectionProjectView origin={pm.origin} repositoryId={pm.repositoryId} pm={pm}
        page={page} onPage={next=>page.set(next)}
        refreshGeneration={props.refreshGeneration} read={props.read} readTree={props.readTree} choose={props.choose}
        entry={props.entry} onEntry={props.onEntry} onPlan={props.onPlan} facts={props.facts}/>}/>}
  </If>;
}

/** Shared scope consumer. The shell owns the controller across PM and Whiteboard navigation. */
export function DirectionProjectView(props: DirectionViewProps & {readonly pm:ProjectPmConversation; readonly page:()=>Page; readonly onPage:(page:Page)=>void}) {
  return <DirectionProject origin={props.origin} repositoryId={props.repositoryId} pm={props.pm}
    refreshGeneration={props.refreshGeneration} read={props.read} readTree={props.readTree} choose={props.choose}
    entry={props.entry} onEntry={props.onEntry} onPlan={props.onPlan} facts={props.facts} page={props.page} onPage={props.onPage} />;
}

function DirectionProject(props: DirectionViewProps & {readonly pm:ProjectPmConversation; readonly page: () => Page; readonly onPage: (page: Page) => void}) {
  const tree = createFeatureTree(() => ({
    origin: props.origin, repositoryId: props.repositoryId, refreshGeneration: props.refreshGeneration, read: props.readTree ?? fetchFeatureTree,
  }));
  const result = signal<{ readonly key: string; readonly read: DirectionRead } | null>(null);
  const key = () => JSON.stringify([props.origin, props.repositoryId]);
  const chosen = signal(0);
  const choose = async (input: DirectionChoiceInput) => {
    const saved = await (props.choose ?? chooseDirection)(props.repositoryId, input);
    // A refusal can mean that the page shows an old choice.
    chosen.update((count) => count + 1);
    return saved;
  };
  effect(() => {
    void props.refreshGeneration;
    void props.pm.revision();
    void chosen();
    const origin = props.origin;
    if (origin === null) return;
    const [own, repositoryId, read] = [key(), props.repositoryId, props.read ?? fetchDirection];
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      const next = await read(origin, repositoryId, abort.signal);
      if (abort.signal.aborted) return;
      const last = result();
      const same = last?.key === own && last.read.state === "ok" && next.state === "ok" &&
        shownParts(last.read.value) === shownParts(next.value);
      // An equal board draws nothing again, so the view and its selection stay put.
      if (!same) result.set({ key: own, read: next });
      const pending = next.state === "unavailable" && next.reason === "direction_pending";
      timer = setTimeout(() => void load(), pending ? PENDING_RETRY_MS : REFRESH_MS);
    };
    void load();
    return () => {
      abort.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  });
  const current = () => {
    const last = result();
    return last?.key === key() ? last.read : null;
  };
  const snapshot = () => {
    const now = current();
    return now?.state === "ok" ? now.value : null;
  };
  const reason = () => {
    const now = current();
    return now?.state === "unavailable" ? now.reason : null;
  };
  return (
    <View testID="direction-view" class="flex-1 min-h-0">
      <If
        when={snapshot()}
        else={
          <View class="min-h-0 flex-1 gap-3"><If
            when={reason()}
            else={<Loading />}
          >
            {(why) => (
              // Without a whiteboard there is no conversation, and the tree still shows what the product does.
              <View class="min-h-0 flex-1 gap-3">
                <PageSwitch page={props.page()} onPage={props.onPage} />
                <If when={props.page() === "board"} else={<FeatureTreeView tree={tree()} goal={null} quoted={[]} />}>
                  <If when={why() === "direction_pending"} else={<Unavailable reason={why()} />}><Loading /></If>
                </If>
              </View>
            )}
          </If><PmChatPanel chat={props.pm.chat} board={null} tree={tree()} selected={null} facts={props.facts ?? NO_FACTS} /></View>
        }
      >
        {(now) => (
          // Another repository gets another conversation.
          <Each of={[key()]} key={(own) => own}>
            {(own) => (
              <Board
                page={props.page()}
                onPage={props.onPage}
                tree={tree()}
                snapshot={now()}
                entry={props.entry}
                onEntry={props.onEntry}
                onPlan={props.onPlan}
                facts={props.facts ?? NO_FACTS}
                onChoose={choose}
                chat={props.pm.chat}
              />
            )}
          </Each>
        )}
      </If>
    </View>
  );
}
