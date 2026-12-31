import { Diagram, type Connection, type DiagramNode } from "dev-ui";
import { computed, effect, openUrl, Scroll, signal, Text, View } from "nsh";
import type { DirectionSnapshotV1 } from "@rh/core/operator/direction";
import { CopyButton } from "../../components/CommandLine";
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
  Spinner,
  Tabs,
  TabsList,
  TabsTrigger,
  type BadgeVariant,
} from "../../ui";
import type { EntryPlan } from "../architecture/architecture-plan";
import { boardChanges, hasChanges, readSeen, writeSeen, type BoardChanges, type EntryChange } from "./board-changes";
import { layoutBoard, type PlacedBoard } from "./board-layout";
import { GOAL, readBoardText, type BoardEntry, type DirectionBoard } from "./board-text";
import { fetchDirection, type DirectionRead, type DirectionReader } from "./direction-api";

const REFRESH_MS = 60_000;
const PENDING_RETRY_MS = 4_000;
/** The zoom of the first view of a board that does not fit: a 14 px title shows at 10 px. */
const READABLE_ZOOM = 0.72;

type StandingKey = "owner" | "pm" | "assumed" | "open";

const standingKey = (entry: BoardEntry): StandingKey => entry.decidedBy ?? (entry.standing === "open" ? "open" : "assumed");
const standingText = (entry: BoardEntry) => t(`direction.standing.${standingKey(entry)}` as OperatorMessageKey);

const STANDING_BADGE: Readonly<Record<StandingKey, BadgeVariant>> = {
  owner: "secondary",
  pm: "secondary",
  assumed: "warning",
  open: "info",
};

/** The width of `text` at 14 px in the UI font, estimated from above: a CJK glyph is 1 em. */
const textWidth = (text: string) => [...text].reduce((sum, glyph) => sum + (glyph.charCodeAt(0) >= 0x2e80 ? 14 : 8), 0);

const NODE_HEIGHT = 50;
const nodeWidth = (id: string, title: string) => Math.min(360, Math.max(148, textWidth(title) + textWidth(id) + 36));

interface Drawing extends PlacedBoard {
  readonly board: DirectionBoard;
}

/** The drawing of the board text, or the fault that prevents it. */
function draw(text: string): Drawing | string {
  try {
    const board = readBoardText(text);
    const placed = layoutBoard(
      board,
      { goal: t("direction.goal"), shared: t("direction.shared"), open: t("direction.open") },
      {
        node: (id, title) => ({ width: nodeWidth(id, title), height: NODE_HEIGHT }),
        group: (label) => ({ width: textWidth(label) + 8, height: 20 }),
      },
    );
    return { board, ...placed };
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** A frame and its title lie under the boxes of the goal and the entries, and only the boxes take a press. */
interface BoardNode extends DiagramNode {
  readonly part: "frame" | "title" | "box";
  readonly entry: BoardEntry | null;
}

function NodeBox(props: { readonly node: BoardNode; readonly selected: boolean; readonly changed: boolean }) {
  const entry = () => props.node.entry;
  const standing = () => entry()?.standing;
  return (
    <View
      class={cn(
        "flex-1 justify-center gap-0.5 rounded-md bg-card px-2.5",
        props.selected ? "border-2 border-primary" : "border border-border",
        !props.selected && standing() === "assumed" && "border-dashed border-warning",
        !props.selected && standing() === "open" && "border-info",
      )}
    >
      <View class="flex-row items-center gap-1.5">
        <Text class="flex-1 text-sm font-semibold text-strong line-clamp-1">{props.node.title}</Text>
        <If when={entry()}>
          {(own) => <Text class="font-mono text-xs text-muted-foreground">{own().id}</Text>}
        </If>
      </View>
      <If when={entry()}>
        {(own) => (
          <Text
            class={cn(
              "text-xs line-clamp-1",
              standing() === "decided" ? "text-muted-foreground" : standing() === "open" ? "text-info-text" : "text-warning-text",
            )}
          >
            {props.changed ? `${standingText(own())} · ${t("direction.changed")}` : standingText(own())}
          </Text>
        )}
      </If>
    </View>
  );
}

function BoardCanvas(props: {
  readonly fitKey: string;
  readonly drawing: Drawing;
  readonly selected: string | null;
  readonly changed: ReadonlySet<string>;
  readonly onSelect: (id: string | null) => void;
}) {
  const nodes = computed((): BoardNode[] => {
    const { board, graph, layout } = props.drawing;
    const entries = new Map(board.entries.map((entry) => [entry.id, entry]));
    const under = (part: "frame" | "title") =>
      layout.groups.map((group, index): BoardNode => ({
        id: `${part}-${index}`, part, entry: null, title: graph.groups[index]!.label, selectable: false,
        ...(part === "frame" ? group.rect : group.label),
      }));
    return [
      ...under("frame"),
      ...under("title"),
      // The keyboard goes through the boxes in text order.
      ...[GOAL, ...board.entries.map((entry) => entry.id)].map((id): BoardNode => {
        const index = graph.nodes.findIndex((node) => node.id === id);
        const { label } = graph.nodes[index]!;
        const entry = entries.get(id) ?? null;
        return {
          id, part: "box", entry, title: label, ...layout.nodes[index]!,
          accessibilityLabel: entry ? `${id}, ${label}, ${standingText(entry)}` : label,
        };
      }),
    ];
  });
  const edges = computed(() => {
    const { graph, layout, board } = props.drawing;
    const assumed = new Set(board.entries.filter((entry) => entry.standing === "assumed").map((entry) => entry.id));
    const lit = props.selected;
    return layout.edges.map((edge, index): Connection => {
      const { from, to } = graph.edges[index]!;
      const active = lit !== null && (from === lit || to === lit);
      return { from, to, points: edge.turns, dashed: assumed.has(to), active, dimmed: lit !== null && !active };
    });
  });
  return (
    <View
      testID="direction-canvas-region"
      accessibilityLabel={t("direction.canvas")}
      class="relative min-h-96 flex-1 overflow-hidden rounded-md border border-border"
    >
      <Diagram
        testID="direction-canvas"
        nodes={nodes()}
        edges={edges()}
        selected={props.selected ?? undefined}
        onSelect={props.onSelect}
        onSurfacePress={() => props.onSelect(null)}
        fitKey={props.fitKey}
        readableZoom={READABLE_ZOOM}
        wheel="pan"
        labels={{
          zoomIn: t("architecture.map.zoomIn"),
          zoomOut: t("architecture.map.zoomOut"),
          fit: t("architecture.map.fitLabel"),
        }}
        renderNode={(node, { selected }) => (
          <If
            when={node().part === "box"}
            else={
              <If
                when={node().part === "title"}
                else={<View class="flex-1 rounded-lg border border-hairline bg-recessed" />}
              >
                <Text class="text-sm font-semibold text-muted-foreground line-clamp-1">{node().title}</Text>
              </If>
            }
          >
            <NodeBox node={node()} selected={selected()} changed={props.changed.has(node().id)} />
          </If>
        )}
      />
    </View>
  );
}

function openLink(url: string): void {
  if (url.startsWith("https://")) void openUrl(url).catch(() => {});
}

function EntryLinks(props: {
  readonly title: string;
  readonly entries: readonly { readonly id: string; readonly title: string }[];
  readonly onSelect: (id: string) => void;
}) {
  return (
    <If when={props.entries.length > 0}>
      <View class="gap-1 pt-1">
        <Text class="text-xs text-muted-foreground">{props.title}</Text>
        <Each of={props.entries} key={(entry) => entry.id}>
          {(entry) => (
            <Button
              testID={`direction-go-${entry().id}`}
              size="sm"
              variant="ghost"
              class="justify-start"
              onPress={() => props.onSelect(entry().id)}
            >
              {entry().id === GOAL ? entry().title : `${entry().id} ${entry().title}`}
            </Button>
          )}
        </Each>
      </View>
    </If>
  );
}

function PlaceIds(props: { readonly title: string; readonly ids: readonly string[] }) {
  return (
    <If when={props.ids.length > 0}>
      <View class="gap-0.5">
        <Text class="text-xs text-muted-foreground">{props.title}</Text>
        <Each of={props.ids} key={(id) => id}>
          {(id) => <Text class="font-mono text-xs text-foreground">{id()}</Text>}
        </Each>
      </View>
    </If>
  );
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
    <View testID="direction-changes" class="gap-2">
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
    </View>
  );
}

function Inspector(props: {
  readonly board: DirectionBoard;
  readonly issueUrl: string;
  readonly changes: BoardChanges | null;
  /** The last look could not be read or compared. */
  readonly changesUnknown: boolean;
  readonly onSeen: () => void;
  readonly selected: string | null;
  readonly onSelect: (id: string) => void;
  readonly onPlan?: (plan: EntryPlan) => void;
}) {
  const entry = () => props.board.entries.find((each) => each.id === props.selected) ?? null;
  const goal = () => ({ id: GOAL, title: t("direction.goal") });
  const parent = () => {
    const id = entry()?.parent;
    return id === GOAL ? [goal()] : props.board.entries.filter((each) => each.id === id);
  };
  const unsettled = () => props.board.entries.filter((each) => each.standing === "open");
  const children = () => props.board.entries.filter((each) => each.parent === props.selected);
  return (
    <Card size="xs" class="w-80 shrink-0">
      <Scroll testID="direction-inspector" class="flex-1" contentClass="gap-2.5">
        <If
          when={entry()}
          else={
            <View class="gap-2.5">
              <If when={props.selected === GOAL}>
                <View testID="direction-goal-entry" class="gap-2.5">
                  <Text class="text-base font-semibold text-strong">{t("direction.goal")}</Text>
                  <Text class="text-sm text-foreground">{props.board.goal.sentence}</Text>
                  <If when={props.board.goal.source}>
                    {(source) => <ExternalLink testID="direction-source" href={source()} label={t("direction.source")} />}
                  </If>
                </View>
              </If>
              <If when={props.selected === null && props.changesUnknown}>
                <View testID="direction-changes-unknown" class="gap-1.5">
                  <Text class="text-sm text-warning-text">{t("direction.changes.unknown")}</Text>
                  <Button size="sm" variant="outline" onPress={props.onSeen}>{t("direction.changes.restart")}</Button>
                </View>
              </If>
              <If when={props.selected === null ? props.changes : null}>
                {(changes) => <Changes changes={changes()} onSelect={props.onSelect} onSeen={props.onSeen} />}
              </If>
              <If when={props.selected === null && (props.board.open !== "" || unsettled().length > 0)}>
                <View testID="direction-open" class="gap-1.5">
                  <Text class="text-base font-semibold text-strong">{t("direction.open")}</Text>
                  <EntryLinks title={t("direction.standing.open")} entries={unsettled()} onSelect={props.onSelect} />
                  <If when={props.board.open !== ""}>
                    <Markdown markdown={props.board.open} onLinkPress={openLink} />
                  </If>
                </View>
              </If>
              <If when={props.selected === null && props.board.earlier !== ""}>
                <View testID="direction-earlier" class="gap-1.5">
                  <Text class="text-base font-semibold text-strong">{t("direction.earlier")}</Text>
                  <Markdown markdown={props.board.earlier} onLinkPress={openLink} />
                </View>
              </If>
              <If when={props.selected === null}>
                <View testID="direction-correct" class="gap-1">
                  <Text class="text-xs text-muted-foreground">{t("direction.pick")}</Text>
                  <Text class="text-xs text-muted-foreground">{t("direction.correct")}</Text>
                  <If when={props.board.pm}>
                    {(pm) => <Text class="text-xs text-muted-foreground">{t("direction.pm", { name: pm() })}</Text>}
                  </If>
                </View>
              </If>
            </View>
          }
        >
          {(own) => (
            <View testID="direction-entry" class="gap-2.5">
              <View class="flex-row flex-wrap items-center gap-2">
                <Text class="font-mono text-xs text-muted-foreground">{own().id}</Text>
                <Badge variant={STANDING_BADGE[standingKey(own())]}>{standingText(own())}</Badge>
              </View>
              <Text class="text-base font-semibold text-strong">{own().title}</Text>
              <Markdown markdown={own().sentence} onLinkPress={openLink} />
              <ExternalLink testID="direction-source" href={own().source} label={t("direction.source")} />
              <CopyButton
                testID="direction-copy"
                label={t("direction.copy")}
                value={t("direction.copy.text", { id: own().id, title: own().title, url: props.issueUrl })}
              />
              <If when={own().places}>
                {(places) => (
                  <View testID="direction-places" class="gap-1.5">
                    <PlaceIds title={t("direction.places.lands")} ids={places().lands === null ? [] : [places().lands!]} />
                    <PlaceIds title={t("direction.places.meets")} ids={places().meets} />
                    <If when={props.onPlan}>
                      {(show) => (
                        <Button
                          testID="direction-show-plan"
                          size="sm"
                          variant="outline"
                          onPress={() => show()({ id: own().id, title: own().title, ...places() })}
                        >
                          {t("direction.places.show")}
                        </Button>
                      )}
                    </If>
                  </View>
                )}
              </If>
              <EntryLinks title={t("direction.parent")} entries={parent()} onSelect={props.onSelect} />
              <EntryLinks title={t("direction.children")} entries={children()} onSelect={props.onSelect} />
            </View>
          )}
        </If>
      </Scroll>
    </Card>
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

function BoardText(props: { readonly text: string }) {
  return (
    <Card size="sm" class="min-h-0 flex-1">
      <Scroll testID="direction-text" class="flex-1">
        <Markdown markdown={props.text} onLinkPress={openLink} />
      </Scroll>
    </Card>
  );
}

function Board(props: {
  readonly snapshot: DirectionSnapshotV1;
  readonly initialEntry?: string | null;
  readonly onPlan?: (plan: EntryPlan) => void;
}) {
  const shown = signal<"graph" | "text">("graph");
  const picked = signal<string | null>(props.initialEntry ?? null);
  const drawing = computed(() => draw(props.snapshot.issue.body));
  const drawn = () => {
    const now = drawing();
    return typeof now === "string" ? null : now;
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
  const selected = () => (drawn()?.graph.nodes.some((node) => node.id === picked()) ? picked() : null);
  const select = (id: string | null) => picked.set(id);
  return (
    <View class="flex-1 gap-3 min-h-0">
      <View class="flex-row items-center gap-3">
        <If when={drawn()} else={<View class="flex-1" />}>
          {(now) => (
            <View class="flex-1 gap-0.5">
              <Text testID="direction-goal" class="text-sm font-medium text-strong line-clamp-2">
                {`${t("direction.goal")}: ${now().board.goal.sentence}`}
              </Text>
              <If when={now().board.order}>
                {(order) => (
                  <Text testID="direction-order" class="text-sm text-foreground line-clamp-3">
                    {`${t("direction.order")}: ${order()}`}
                  </Text>
                )}
              </If>
            </View>
          )}
        </If>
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
        <If when={drawn()}>
          <Tabs value={shown()} onValueChange={(next) => shown.set(next as "graph" | "text")}>
            <TabsList testID="direction-shown" accessibilityLabel={t("direction.shown")}>
              <TabsTrigger testID="direction-shown-graph" value="graph">{t("direction.shown.graph")}</TabsTrigger>
              <TabsTrigger testID="direction-shown-text" value="text">{t("direction.shown.text")}</TabsTrigger>
            </TabsList>
          </Tabs>
        </If>
      </View>
      <If
        when={drawn()}
        else={
          <View class="flex-1 gap-3 min-h-0">
            <Alert testID="direction-broken" variant="warning">
              <AlertTitle>{t("direction.broken.title")}</AlertTitle>
              <AlertDescription>
                <Text class="font-mono text-xs">{String(drawing())}</Text>
              </AlertDescription>
            </Alert>
            <BoardText text={props.snapshot.issue.body} />
          </View>
        }
      >
        {(now) => (
          <View class="flex-1 gap-3 min-h-0">
            <If when={now().board.graphFaults.length > 0}>
              <Alert testID="direction-differs" variant="warning">
                <AlertTitle>{t("direction.differs.title")}</AlertTitle>
                <AlertDescription>
                  {t("direction.differs.body", { places: now().board.graphFaults.join(", ") })}
                </AlertDescription>
              </Alert>
            </If>
            <If when={shown() === "graph"} else={<BoardText text={props.snapshot.issue.body} />}>
              <View class="flex-1 flex-row gap-3 min-h-0">
                <BoardCanvas
                  fitKey={`${props.snapshot.issue.url} ${props.snapshot.issue.updated_at}`}
                  drawing={now()}
                  selected={selected()}
                  changed={changed()}
                  onSelect={select}
                />
                <Inspector
                  board={now().board}
                  issueUrl={props.snapshot.issue.url}
                  changes={changes()}
                  changesUnknown={compared() === "unknown"}
                  onSeen={markSeen}
                  selected={selected()}
                  onSelect={select}
                  onPlan={props.onPlan}
                />
              </View>
            </If>
          </View>
        )}
      </If>
    </View>
  );
}

/**
 * The direction board of one repository, for reading only: the PM changes the issue, and this view follows it. The
 * first glance gives modules, titles and standings; an entry opens with its sentence and its source.
 */
export function DirectionView(props: {
  readonly origin: string | null;
  readonly repositoryId: string;
  readonly refreshGeneration: number;
  readonly read?: DirectionReader;
  /** The entry to open first, on the way back from the map. */
  readonly initialEntry?: string | null;
  /** Shows the places of an entry on the architecture map. */
  readonly onPlan?: (plan: EntryPlan) => void;
}) {
  const result = signal<{ readonly key: string; readonly read: DirectionRead } | null>(null);
  const key = () => JSON.stringify([props.origin, props.repositoryId]);
  effect(() => {
    void props.refreshGeneration;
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
          <If
            when={reason()}
            else={
              <View class="flex-row items-center gap-2">
                <Spinner />
                <Text class="text-sm text-muted-foreground">{t("direction.loading")}</Text>
              </View>
            }
          >
            {(why) => <Unavailable reason={why()} />}
          </If>
        }
      >
        {(now) => <Board snapshot={now()} initialEntry={props.initialEntry} onPlan={props.onPlan} />}
      </If>
    </View>
  );
}
