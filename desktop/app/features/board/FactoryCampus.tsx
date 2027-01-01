import { Canvas, computed, pixelRatio, reduceMotion, Scroll, signal, Text, View } from "nsh";
import { eventsUntil } from "@rh/core/board/day-line";
import type { DayEventV1 } from "@rh/core/board/day";
import { localTimeWords } from "../../api/reads";
import { t, type OperatorMessageKey } from "../../i18n";
import { campus as colors } from "../../theme/campus";
import { Button } from "../../ui";
import type { BoardRepositoryOption } from "./board-api";
import type { DayRead } from "./day-api";
import { drawCampus, type CampusHit } from "./campus-draw";
import { PAGE_SIZE, type Point } from "./campus-layout";
import { campusProjection, type CampusRepo } from "./campus-model";

function readLabel(repo: CampusRepo) {
  if (repo.read.state !== "ok") return repo.label;
  const at = repo.read.day.observed_at;
  return t("campus.read", { name: repo.label, time: localTimeWords(at, Date.parse(at)) });
}

function status(repo: CampusRepo) {
  const { read } = repo;
  if (read.state === "pending") return t("campus.loading");
  if (read.state === "unavailable") return t(`line.reason.${read.reason}` as OperatorMessageKey);
  const gaps = read.day.missing.filter((g) => g.reason === "truncated");
  const label = gaps.map((g) =>
    g.source === "checks" ? t("campus.checks") : g.source === "reviews" ? t("campus.reviews") : t("campus.partial"),
  );
  if (repo.blocked) label.push(t("campus.blocked", { count: repo.blocked }));
  if (repo.active) label.push(t("campus.tasks", { count: repo.active }));
  label.push(t("campus.merged", { count: repo.merged }));
  return [...new Set(label)].join(" · ");
}

export function FactoryCampus(props: {
  readonly repositories: readonly BoardRepositoryOption[];
  readonly reads: ReadonlyMap<string, DayRead>;
  readonly at: number;
  readonly full: boolean;
  readonly enter: (id: string, pull?: number) => void;
  readonly words: (event: DayEventV1) => string;
}) {
  const project = campusProjection();
  const page = signal(0);
  const zoom = signal(1);
  const pan = signal<Point>({ x: 0, y: 0 });
  let touch: Point | null = null;
  let hits: CampusHit[] = [];
  const fit = () => {
    pan.set({ x: 0, y: 0 });
    zoom.set(1);
  };
  // The canvas needs every tick. Rebuild the text and lists only across an event boundary.
  const cursor = computed(() => {
    let latest = -Infinity;
    for (const read of props.reads.values()) {
      if (read.state !== "ok") continue;
      const last = read.day.events[eventsUntil(read.day, props.at) - 1];
      if (last) latest = Math.max(latest, Date.parse(last.at));
    }
    return latest;
  });
  const repos = computed(() =>
    props.repositories.map((r, i) =>
      project(r, colors.repositories[i % colors.repositories.length]!, props.reads.get(r.id) ?? { state: "pending" }, cursor()),
    ),
  );
  const busy = computed(() => repos().filter((r) => r.active || r.recent.length || r.read.state !== "ok"));
  const grouped = computed(() => (repos().length > PAGE_SIZE ? repos().length - busy().length : 0));
  const pool = computed(() => (grouped() ? busy() : repos()));
  const pages = computed(() => Math.max(1, Math.ceil(pool().length / PAGE_SIZE)));
  const current = () => Math.min(page(), pages() - 1);
  const visible = () => pool().slice(current() * PAGE_SIZE, (current() + 1) * PAGE_SIZE);
  const ranked = computed(() =>
    [...repos()].sort(
      (a, b) => Number(b.read.state !== "ok") - Number(a.read.state !== "ok") || b.blocked - a.blocked || b.active - a.active,
    ),
  );
  const recent = computed(() =>
    repos()
      .flatMap((repo) => repo.recent.slice(-5).map((event) => ({ repo, event })))
      .sort((a, b) => Date.parse(b.event.at) - Date.parse(a.event.at))
      .slice(0, 5),
  );
  const total = (field: "active" | "blocked" | "merged") => repos().reduce((n, r) => n + r[field], 0);
  const missing = () => repos().filter((r) => r.read.state !== "ok").length;
  return (
    <View testID="factory-campus" class={props.full ? "flex-1 gap-2" : "gap-2"}>
      <View class="flex-row flex-wrap items-center gap-3">
        <Text testID="campus-active" class="text-sm font-semibold text-foreground">
          {t("campus.active", { count: total("active") })}
        </Text>
        <Text class="text-sm text-danger-text">{t("campus.blocked", { count: total("blocked") })}</Text>
        <Text class="text-sm text-foreground">{t("campus.done", { count: total("merged") })}</Text>
        <If when={missing() > 0}>
          <Text testID="campus-missing" class="text-sm text-warning-text">
            {t("campus.noData", { count: missing() })}
          </Text>
        </If>
        <If when={grouped() > 0}>
          <Text class="text-sm text-muted-foreground">{t("campus.idle", { count: grouped() })}</Text>
        </If>
      </View>
      <View
        class={props.full ? "flex-1 flex-row overflow-hidden rounded-lg" : "h-120 flex-row overflow-hidden rounded-lg"}
        style={{ backgroundColor: colors.night }}
      >
        <View class="relative flex-1 min-w-0 overflow-hidden">
          <Canvas
            testID="campus-map"
            class="flex-1"
            onTouchStart={(e) => {
              touch = { x: e.pageX - pan().x, y: e.pageY - pan().y };
            }}
            onTouchMove={(e) => {
              if (touch) pan.set({ x: e.pageX - touch.x, y: e.pageY - touch.y });
            }}
            onTouchEnd={() => {
              touch = null;
            }}
            onTouchCancel={() => {
              touch = null;
            }}
            onPress={(event) => {
              if (!event) return;
              const { x, y } = event.position;
              const target = hits
                .filter((h) => Math.abs(x - h.x) <= h.radius && Math.abs(y - h.y) <= h.radius)
                .sort((a, b) => Math.hypot(x - a.x, y - a.y) - Math.hypot(x - b.x, y - b.y))[0];
              if (target) props.enter(target.id, target.pr);
            }}
            draw={(cx, size) => {
              hits = drawCampus(cx, size.width, size.height, {
                repos: visible(),
                at: props.at,
                still: reduceMotion(),
                density: pixelRatio(),
                zoom: zoom(),
                pan: pan(),
                labels: {
                  home: t("campus.you"),
                  test: t("campus.test"),
                  dock: t("campus.pad"),
                  other: t("campus.other"),
                  merged: t("line.stage.merged"),
                },
              });
            }}
          />
          <If when={!pool().length}>
            <Text class="absolute inset-x-0 top-24 text-center text-sm" style={{ color: colors.paper }}>
              {repos().length ? t("campus.idle", { count: repos().length }) : t("campus.empty")}
            </Text>
          </If>
          <View class="absolute bottom-2 left-2 flex-row items-center gap-1">
            <Button
              size="icon-sm"
              variant="secondary"
              testID="campus-minus"
              accessibilityLabel={t("board.map.zoomOut")}
              disabled={zoom() <= 0.5}
              onPress={() => zoom.update((v) => v - 0.25)}
            >
              −
            </Button>
            <Button
              size="icon-sm"
              variant="secondary"
              testID="campus-plus"
              accessibilityLabel={t("board.map.zoomIn")}
              disabled={zoom() >= 4}
              onPress={() => zoom.update((v) => v + 0.25)}
            >
              +
            </Button>
            <Button size="sm" variant="secondary" testID="campus-fit" onPress={fit}>
              {t("board.map.fit")}
            </Button>
            <If when={pages() > 1}>
              <Button
                size="icon-sm"
                variant="secondary"
                accessibilityLabel={t("campus.prev")}
                disabled={!current()}
                onPress={() => {
                  page.set(current() - 1);
                  fit();
                }}
              >
                ‹
              </Button>
              <Text class="text-xs" style={{ color: colors.paper }}>
                {current() + 1} / {pages()}
              </Text>
              <Button
                size="icon-sm"
                variant="secondary"
                testID="campus-next"
                accessibilityLabel={t("campus.next")}
                disabled={current() + 1 >= pages()}
                onPress={() => {
                  page.set(current() + 1);
                  fit();
                }}
              >
                ›
              </Button>
            </If>
          </View>
        </View>
        <View class="w-48 gap-2 py-2 pr-2">
          <View class="flex-1 rounded-md p-2 gap-1" style={{ backgroundColor: colors.ink }}>
            <Text class="text-sm font-semibold" style={{ color: colors.paper }}>
              {t("campus.repos", { count: repos().length })}
            </Text>
            <Scroll class="flex-1">
              <Each of={ranked()} key={(r) => r.id}>
                {(r) => (
                  <View
                    testID={`campus-repo-${r().id}`}
                    role="button"
                    focusable
                    onPress={() => props.enter(r().id)}
                    class="rounded-sm px-1 py-1 hover:bg-white/10 active:bg-white/20 focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Text class="text-xs font-semibold line-clamp-1" style={{ color: r().color }}>
                      {readLabel(r())}
                    </Text>
                    <Text class="text-xs" style={{ color: r().blocked || r().read.state !== "ok" ? colors.warm : colors.roof }}>
                      {status(r())}
                    </Text>
                  </View>
                )}
              </Each>
            </Scroll>
          </View>
          <Scroll class="rounded-md" contentClass="p-2 gap-1" style={{ backgroundColor: colors.ink, maxHeight: "48%" }}>
            <Text class="text-xs font-semibold" style={{ color: colors.paper }}>
              {t("campus.recent")}
            </Text>
            <If when={!recent().length}>
              <Text class="text-xs" style={{ color: colors.steel }}>
                {t("line.log.empty")}
              </Text>
            </If>
            <Each of={recent()} key={(item) => item.repo.id + ":" + item.event.id}>
              {(item) => (
                <View
                  role="button"
                  focusable
                  class="rounded-sm hover:bg-white/10 active:bg-white/20 focus-visible:ring-2 focus-visible:ring-ring"
                  onPress={() => props.enter(item().repo.id, item().event.pull_request)}
                >
                  <Text class="text-xs line-clamp-1" style={{ color: item().repo.color }}>
                    {localTimeWords(item().event.at, Date.parse(item().event.at))} {item().repo.label} #
                    {item().event.pull_request}
                  </Text>
                  <Text class="text-xs line-clamp-1" style={{ color: colors.roof }}>
                    {props.words(item().event)}
                  </Text>
                </View>
              )}
            </Each>
          </Scroll>
        </View>
      </View>
      <Text class="text-xs text-muted-foreground">{t("campus.note")}</Text>
    </View>
  );
}
