import { Diagram, type Connection, type DiagramNode } from "dev-ui";
import { computed, effect, openUrl, Scroll, signal, Text, untracked, View } from "nsh";
import type { DirectionSnapshotV1 } from "@rh/core/operator/direction";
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
  Item,
  Markdown,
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
import { boardChanges, hasChanges, readSeen, writeSeen, type BoardChanges, type EntryChange } from "./board-changes";
import { layoutBoard, type PlacedBoard, type Sides } from "./board-layout";
import { measureBoard } from "./board-measure";
import { readSides, writeSides } from "./board-sides";
import { fetchDirection, type DirectionRead, type DirectionReader } from "./direction-api";
import { PmChatPanel } from "./PmChat";
import { pmChatText, type PmChat } from "./pm-chat-api";
import type { ProjectPmConversation } from "./PmChatScope";

const REFRESH_MS = 60_000;
const PENDING_RETRY_MS = 4_000;

type StandingKey = "owner" | "pm" | "assumed" | "open";

const standingKey = (entry: BoardEntry): StandingKey => entry.decidedBy ?? (entry.standing === "open" ? "open" : "assumed");
const standingText = (entry: BoardEntry) => t(`direction.standing.${standingKey(entry)}` as OperatorMessageKey);

/** The width from which the graph and the conversation stand beside each other: Tailwind's `xl` less the sidebar. */
const ROOM_FOR_BOTH = 1000;

type Shown = "graph" | "rest" | "text";
export type DirectionPage = "board" | "features";
type Page = DirectionPage;

interface Drawing extends PlacedBoard {
  readonly board: DirectionBoard;
}

/** The drawing of the board text, or the fault that prevents it. */
function draw(text: string, kept: Sides): Drawing | string {
  try {
    const board = readBoardText(text);
    return { board, ...layoutBoard(board, kept, measureBoard(board)) };
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

interface BoardNode extends DiagramNode {
  /** Null for the goal. */
  readonly entry: BoardEntry | null;
}

function NodeBox(props: { readonly node: BoardNode; readonly selected: boolean; readonly changed: boolean }) {
  const entry = () => props.node.entry;
  const standing = () => entry()?.standing;
  const head = () => {
    const own = entry();
    if (own === null) return t("direction.goal");
    return [own.id, standingText(own), ...(props.changed ? [t("direction.changed")] : [])].join(" · ");
  };
  return (
    <View
      class={cn(
        "flex-1 justify-center rounded-md px-3",
        entry()?.parent === GOAL ? "bg-recessed" : "bg-card",
        props.selected || entry() === null ? "border-2 border-primary" : "border border-border",
        !props.selected && standing() === "assumed" && "border-dashed border-warning",
        !props.selected && standing() === "open" && "border-info",
      )}
    >
      <Text
        class={cn(
          "text-xs line-clamp-1",
          standing() === "assumed" ? "text-warning-text" : standing() === "open" ? "text-info-text" : "text-muted-foreground",
        )}
      >
        {head()}
      </Text>
      <Text class={entry() === null ? "text-sm text-strong" : "text-sm font-medium text-strong line-clamp-2"}>{props.node.title}</Text>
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
  readonly onSelect: (id: string | null) => void;
}) {
  // The keyboard goes through the boxes in text order.
  const nodes = computed((): BoardNode[] => {
    const { board, boxes } = props.drawing;
    return [
      { id: GOAL, entry: null, title: board.goal.sentence, ...boxes.get(GOAL)!, accessibilityLabel: `${t("direction.goal")}: ${board.goal.sentence}` },
      ...board.entries.map((entry): BoardNode => ({
        id: entry.id, entry, title: entry.title, ...boxes.get(entry.id)!,
        accessibilityLabel: `${entry.id}, ${entry.title}, ${standingText(entry)}`,
      })),
    ];
  });
  const edges = computed(() => {
    const assumed = new Set(props.drawing.board.entries.filter((entry) => entry.standing === "assumed").map((entry) => entry.id));
    const lit = props.selected;
    return props.drawing.edges.map((edge): Connection => {
      const active = lit !== null && (edge.from === lit || edge.to === lit);
      return { ...edge, arrows: "none", dashed: assumed.has(edge.to), active, dimmed: lit !== null && !active };
    });
  });
  return (
    <View
      testID="direction-canvas-region"
      accessibilityLabel={t("direction.canvas")}
      class="relative min-h-64 flex-1 overflow-hidden rounded-md border border-border"
    >
      <Diagram
        testID="direction-canvas"
        nodes={nodes()}
        edges={edges()}
        selected={props.selected ?? undefined}
        onSelect={props.onSelect}
        onSurfacePress={() => props.onSelect(null)}
        fitKey={props.fitKey}
        wheel="pan"
        labels={{
          zoomIn: t("architecture.map.zoomIn"),
          zoomOut: t("architecture.map.zoomOut"),
          fit: t("architecture.map.fitLabel"),
        }}
        renderNode={(node, { selected }) => (
          <NodeBox node={node()} selected={selected() || props.quoted.includes(node().id)} changed={props.changed.has(node().id)} />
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

function Changes(props: { readonly changes: BoardChanges; readonly onSelect: (id: string) => void; readonly onSeen: () => void }) {
  return (
    <Scroll testID="direction-changes" class="max-h-72 shrink-0" contentClass="gap-2">
      <Text class="text-base font-semibold text-strong">{t("direction.changes.title")}</Text>
      <If when={props.changes.goal !== null}>
        <Text class="text-sm text-foreground">{t("direction.changes.goal")}</Text>
        <Before text={props.changes.goal!} />
      </If>
      <If when={props.changes.order !== null}>
        <Text class="text-sm text-foreground">{t("direction.changes.order")}</Text>
        <Before text={props.changes.order!} />
      </If>
      <Each of={props.changes.entries} key={(change) => change.id}>
        {(change) => <ChangedEntry change={change()} onSelect={props.onSelect} />}
      </Each>
      <Button testID="direction-seen" size="sm" variant="outline" onPress={props.onSeen}>{t("direction.changes.seen")}</Button>
    </Scroll>
  );
}

const EMPTY: Readonly<Record<string, "missing" | "ambiguous" | "pending">> = {
  board_missing: "missing",
  board_ambiguous: "ambiguous",
  direction_pending: "pending",
};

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

/** The notes beside the graph. A press points at the note, like a press on a box. */
function Notes(props: { readonly board: DirectionBoard; readonly quoted: readonly string[]; readonly onNote: (id: string) => void }) {
  return (
    <Scroll testID="direction-notes" class="max-h-32 shrink-0" contentClass="flex-row flex-wrap gap-2">
      <Each of={props.board.notes} key={(note) => note.id}>
        {(note) => (
          <Item
            testID={`direction-note-${note().id}`}
            variant="outline"
            size="sm"
            class={cn("w-60 flex-col items-start gap-0.5 bg-warning-tint", props.quoted.includes(note().id) && "border-primary bg-warning-tint")}
            selected={props.quoted.includes(note().id)}
            accessibilityLabel={`${t("pm.note")} ${note().id}: ${note().text}`}
            onPress={() => props.onNote(note().id)}
          >
            <Text class="text-xs text-warning-text line-clamp-1">
              {[t("pm.note"), ...(note().on === null ? [] : [note().on === GOAL ? t("direction.goal") : note().on]), ...(note().when === null ? [] : [note().when])].join(" · ")}
            </Text>
            <Text class="text-sm text-foreground line-clamp-2">{note().text}</Text>
          </Item>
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
  readonly entry: string | null;
  readonly onEntry: (id: string | null) => void;
  readonly onPlan?: (plan: EntryPlan) => void;
  readonly chat: PmChat;
}) {
  const shown = signal<Shown>("graph");
  const folded = signal(false);
  // A small window begins with the whole graph. There the conversation lies over it, and a press on a box opens it.
  let measured = false;
  const measure = (width: number) => {
    if (measured || width === 0) return;
    measured = true;
    if (width < ROOM_FOR_BOTH && selected() === null) folded.set(true);
  };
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
  const drawing = computed(() => {
    const own = sides();
    return own?.url === props.snapshot.issue.url ? draw(props.snapshot.issue.body, own.kept) : null;
  });
  effect(() => {
    const now = drawing();
    if (now === null || typeof now === "string") return;
    const { url } = props.snapshot.issue;
    const kept = untracked(sides)!.kept;
    if (JSON.stringify(kept) === JSON.stringify(now.sides)) return;
    writeSides(url, now.sides);
    sides.set({ url, kept: now.sides });
  });
  const drawn = () => {
    const now = drawing();
    return now === null || typeof now === "string" ? null : now;
  };
  const fault = () => {
    const now = drawing();
    return typeof now === "string" ? now : null;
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
  const selected = () => (props.entry !== null && drawn()?.boxes.has(props.entry) ? props.entry : null);
  // Every selection points at its entry, also the one that the page address brings.
  effect(() => {
    const id = selected();
    if (id === null) return;
    untracked(() => {
      chat.quote(id);
      folded.set(false);
    });
  });
  const select = (id: string | null) => {
    if (id === null && pmChatText(chat.draft()) === "" && chat.goalDraft() === null) chat.clearQuotes();
    if (id !== null) shown.set("graph");
    // A note is no box of the graph, so the page address does not hold it.
    const note = drawn()?.board.notes.some((each) => each.id === id) ?? false;
    props.onEntry(note ? null : id);
    if (note) {
      chat.quote(id!);
      folded.set(false);
    }
  };
  const onBoard = () => props.page === "board";
  const quotedBoxes = () => chat.quotes().map((id) => (id === GOAL ? GOAL_BOX : id.startsWith(FEATURE_LABEL_PREFIX) ? id.slice(FEATURE_LABEL_PREFIX.length) : ""));
  const quoteBox = (box: string) => {
    const id = box === GOAL_BOX ? GOAL : `${FEATURE_LABEL_PREFIX}${box}`;
    if (chat.quotes().includes(id)) return chat.unquote(id);
    chat.quote(id);
    folded.set(false);
  };
  return (
    <View class="relative min-h-0 flex-1 flex-row gap-4" onLayout={({ bounds }) => measure(bounds.size.width)}>
      {/* The tree draws fewer columns in a narrow room, so it stays clear of the panel that covers the whiteboard. */}
      <View class={cn("min-h-0 min-w-0 flex-1 gap-3", !onBoard() && !folded() && "pr-96 xl:pr-0")}>
        <View class="flex-row flex-wrap items-center gap-x-3 gap-y-2">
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
            <Text class="text-xs text-muted-foreground">
              {t("direction.updated", { time: new Date(props.snapshot.issue.updated_at).toLocaleString() })}
            </Text>
            <View>
              <ExternalLink
                testID="direction-issue"
                href={props.snapshot.issue.url}
                label={t("direction.issue", { number: props.snapshot.issue.number })}
              />
            </View>
          </If>
          <If when={folded()}>
            <Button testID="pm-unfold" size="sm" variant="outline" class="ml-auto" onPress={() => folded.set(false)}>{t("pm.title")}</Button>
          </If>
        </View>
        <If
          when={onBoard()}
          else={
            <FeatureTreeView tree={props.tree} goal={drawn()?.board.goal.sentence ?? null} quoted={quotedBoxes()} onQuote={quoteBox} />
          }
        >
          <If when={drawn()?.board.order}>
            {(order) => (
              <Text testID="direction-order" class="text-sm text-foreground line-clamp-3">
                {`${t("direction.order")}: ${order()}`}
              </Text>
            )}
          </If>
          <If when={fault()}>
            {(why) => (
              <Alert testID="direction-broken" variant="warning">
                <AlertTitle>{t("direction.broken.title")}</AlertTitle>
                <AlertDescription>
                  <Text class="font-mono text-xs">{why()}</Text>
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
              <BoardCanvas
                fitKey={props.snapshot.issue.url}
                drawing={now()}
                selected={selected()}
                quoted={chat.quotes()}
                changed={changed()}
                onSelect={select}
              />
            )}
          </If>
          <If when={shown() === "graph" && (drawn()?.board.notes.length ?? 0) > 0 ? drawn() : null}>
            {(now) => <Notes board={now().board} quoted={chat.quotes()} onNote={select} />}
          </If>
        </If>
      </View>
      <If when={!folded()}>
        <View class="absolute inset-y-0 right-0 min-h-0 w-96 gap-3 border-l border-border bg-background pl-4 shadow-lg xl:relative xl:shrink-0 xl:shadow-none">
          <If when={compared() === "unknown"}>
            <View testID="direction-changes-unknown" class="gap-1.5">
              <Text class="text-sm text-warning-text">{t("direction.changes.unknown")}</Text>
              <Button size="sm" variant="outline" onPress={markSeen}>{t("direction.changes.restart")}</Button>
            </View>
          </If>
          <If when={changes()}>
            {(own) => <Changes changes={own()} onSelect={select} onSeen={markSeen} />}
          </If>
          <PmChatPanel
            chat={chat}
            board={drawn()?.board ?? null}
            tree={props.tree}
            selected={selected()}
            onSelect={select}
            onPlan={props.onPlan}
            onFold={() => folded.set(true)}
          />
        </View>
      </If>
    </View>
  );
}

/**
 * The whiteboard of one repository beside the conversation with its PM. The first glance gives modules, titles and
 * standings; a press points at an entry with its sentence and its source. The owner changes the goal here, and the PM
 * changes everything else.
 */
export function DirectionView(props: {
  readonly origin: string | null;
  readonly repositoryId: string;
  readonly refreshGeneration: number;
  readonly read?: DirectionReader;
  readonly readTree?: FeatureTreeReader;
  readonly pm: ProjectPmConversation;
  readonly page: DirectionPage;
  readonly onPage: (page: DirectionPage)=>void;
  /** The selected entry. The page address holds it, so the way back from the map finds it again. */
  readonly entry: string | null;
  readonly onEntry: (id: string | null) => void;
  /** Shows the places of an entry on the architecture map. */
  readonly onPlan?: (plan: EntryPlan) => void;
}) {
  const page = () => props.page;
  const tree = createFeatureTree(() => ({
    origin: props.origin, repositoryId: props.repositoryId, refreshGeneration: props.refreshGeneration, read: props.readTree ?? fetchFeatureTree,
  }));
  const result = signal<{ readonly key: string; readonly read: DirectionRead } | null>(null);
  const key = () => JSON.stringify([props.origin, props.repositoryId]);
  effect(() => {
    void props.refreshGeneration;
    void props.pm.revision();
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
        JSON.stringify(last.read.value.issue) === JSON.stringify(next.value.issue);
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
          <View class="min-h-0 flex-1 gap-3">
          <If
            when={reason()}
            else={
              <View class="flex-row items-center gap-2">
                <Spinner />
                <Text class="text-sm text-muted-foreground">{t("direction.loading")}</Text>
              </View>
            }
          >
            {(why) => (
              // The project PM can answer even when the board itself cannot be read.
              <View class="min-h-0 flex-1 gap-3">
                <PageSwitch page={page()} onPage={props.onPage} />
                <If when={page() === "board"} else={<FeatureTreeView tree={tree()} goal={null} quoted={props.pm.chat.quotes().filter(id=>id.startsWith(FEATURE_LABEL_PREFIX)).map(id=>id.slice(FEATURE_LABEL_PREFIX.length))} onQuote={(id)=>{if(id!==GOAL_BOX){const quote=FEATURE_LABEL_PREFIX+id;if(props.pm.chat.quotes().includes(quote))props.pm.chat.unquote(quote);else props.pm.chat.quote(quote)}}} />}>
                  <Unavailable reason={why()} />
                </If>
              </View>
            )}
          </If>
          <PmChatPanel chat={props.pm.chat} board={null} tree={tree()} selected={null} />
          </View>
        }
      >
        {(now) => (
          // The project scope owns the conversation independently of this board.
          <Each of={[key()]} key={(own) => own}>
            {() => (
              <Board
                page={page()}
                onPage={props.onPage}
                tree={tree()}
                snapshot={now()}
                entry={props.entry}
                onEntry={props.onEntry}
                onPlan={props.onPlan}
                chat={props.pm.chat}
              />
            )}
          </Each>
        )}
      </If>
    </View>
  );
}
