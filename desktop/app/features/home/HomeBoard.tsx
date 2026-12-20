import { computed, resource, signal, Text, View } from "nsh";
import type { BbsCardV1, BbsHomeV1, BbsWaitV1 } from "@rh/core/board/bbs";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import { fetchBbsHome } from "../../api/client";
import { registeredLabel } from "../../api/reads";
import { Mascot } from "../../components/Mascot";
import { operatorLocale, t, type OperatorMessageKey } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
import { Alert, AlertDescription, AlertTitle, Badge, Button, Card, CardHeader, CardTitle, Separator, Spinner } from "../../ui";

export interface HomeBoardSource {
  readonly origin: string | null;
  readonly refreshTick: number;
  /** The store retains its old list on read failure. Only a verified list may join the projection. */
  readonly repositories: readonly OperatorRepositoryV1[] | null;
  readonly readBbsHome?: typeof fetchBbsHome;
}

type OpenRepository = (id: string) => void;

export function HomeBoard(props: HomeBoardSource & { readonly onOpen: OpenRepository }) {
  const request = computed(() => {
    const repositories = props.repositories;
    const origin = props.origin;
    if (!origin || !repositories?.length) return null;
    return { origin, repositories, tick: props.refreshTick, read: props.readBbsHome ?? fetchBbsHome };
  });
  const response = resource(request, async (scope) => ({ scope, home: await scope.read() }));
  const state = computed(() => {
    if (!props.origin) return "unavailable";
    if (props.repositories === null) return "registry";
    if (!props.repositories.length) return props.refreshTick > 0 ? "unregistered" : "loading";
    if (response.state() === "errored") return "unavailable";
    // A resource retains its prior value during refresh and on failure. Show only this request's result.
    const value = response();
    if (!value || value.scope !== request() || response.state() !== "ready") return "loading";
    return typeof value.home === "string" ? value.home : { home: value.home, repositories: value.scope.repositories };
  });
  const content = () => {
    const result = state();
    if (typeof result !== "string") {
      return <BoardSnapshot home={result.home} repositories={result.repositories} onOpen={props.onOpen} />;
    }
    if (result === "loading") return <Spinner label={t("home.bbs.loading")} />;
    if (result === "unregistered") {
      return <Text class="text-sm text-muted-foreground">{t("board.parents.noRepository.body")}</Text>;
    }
    return (
      <Alert variant={result === "denied" ? "destructive" : "warning"} live>
        <AlertTitle>{result === "denied" ? t("home.bbs.denied") : t("home.bbs.unavailable")}</AlertTitle>
        <AlertDescription>
          {result === "registry" ? t("board.reason.registry_unavailable")
            : result === "denied" ? t("home.bbs.access") : t("home.bbs.retry")}
        </AlertDescription>
      </Alert>
    );
  };
  return <View>{content()}</View>;
}

function clock(value: string | null): string {
  return value === null ? t("home.bbs.unknown") : value.replace("T", " ").replace(".000Z", "Z").replace("Z", " UTC");
}

function checkTime(value: string | null): string {
  return t(value && Date.parse(value) <= Date.now() ? "home.bbs.pastCheck" : "home.bbs.nextCheck", { time: clock(value) });
}

function waitTarget(wait: BbsWaitV1): string {
  const number = wait.target_number;
  const target = wait.target_kind === "parent" || number === null ? null
    : wait.target_kind === "pull_request" ? `PR #${number}` : t("home.bbs.issue", { number });
  const parent = wait.parent === null ? null : t("board.parent", { number: wait.parent });
  return [target, parent, t(`home.bbs.reason.${wait.category}`)].filter(Boolean).join(" · ");
}

function pageOf<T>(items: () => readonly T[], size: number) {
  const page = signal(0);
  const total = computed(() => Math.ceil(items().length / size));
  const rows = computed(() => items().slice(page() * size, (page() + 1) * size));
  return { page, total, rows };
}

function Pager(props: { readonly pages: ReturnType<typeof pageOf>; readonly section: OperatorMessageKey }) {
  const pages = props.pages;
  return (
    <If when={pages.total() > 1}>
      <View class="flex-row items-center gap-2 self-end">
        <Button
          size="sm" variant="ghost" disabled={pages.page() === 0}
          accessibilityLabel={t("home.bbs.previousPage", { section: t(props.section) })}
          onPress={() => pages.page.update(n => n - 1)}
        >
          {t("home.bbs.previous")}
        </Button>
        <Text class="text-xs font-mono text-muted-foreground">{`${pages.page() + 1} / ${pages.total()}`}</Text>
        <Button
          size="sm" variant="ghost" disabled={pages.page() + 1 === pages.total()}
          accessibilityLabel={t("home.bbs.nextPage", { section: t(props.section) })}
          onPress={() => pages.page.update(n => n + 1)}
        >
          {t("home.bbs.next")}
        </Button>
      </View>
    </If>
  );
}

function RepositoryCard(props: { readonly card: BbsCardV1; readonly name: string; readonly onOpen: OpenRepository }) {
  const count = (value: number | null) => value ?? t("home.bbs.unknown");
  return (
    <Card size="sm" class="flex-1 min-w-80 gap-2" testID={`bbs-repository-${props.card.operator_repository_id}`}>
      <CardHeader action={
        <Badge variant={props.card.freshness === "fresh" ? "secondary" : "warning"}>
          {t(`home.bbs.${props.card.freshness}`)}
        </Badge>
      }>
        <CardTitle>{props.name}</CardTitle>
      </CardHeader>
      <Text class="text-sm text-foreground">
        {t("home.bbs.work", {
          active: count(props.card.active_assignments), slots: count(props.card.held_slots), issues: count(props.card.open_issues),
        })}
      </Text>
      <Text class="text-sm text-foreground">
        {t("home.bbs.inbox", { unread: count(props.card.unread), waits: count(props.card.owner_waits) })}
      </Text>
      <Separator />
      <View class="flex-row items-center flex-wrap gap-2">
        <Text class="flex-1 min-w-44 text-xs text-muted-foreground">{checkTime(props.card.next_check_at)}</Text>
        <Button
          size="sm" variant="outline" accessibilityLabel={t("home.bbs.open", { name: props.name })}
          testID={`bbs-open-${props.card.operator_repository_id}`}
          onPress={() => props.onOpen(props.card.operator_repository_id)}
        >
          {t("nav.board")}
        </Button>
      </View>
    </Card>
  );
}

function BoardSnapshot(props: {
  readonly home: BbsHomeV1;
  readonly repositories: readonly OperatorRepositoryV1[];
  readonly onOpen: OpenRepository;
}) {
  const cards = computed(() => {
    const registered = new Set(props.repositories.map(repo => repo.repository_id));
    return props.home.repositories.filter(card => registered.has(card.operator_repository_id));
  });
  // A stale observation can still point to Progress. Only a card in the current registry and grant can supply its ID.
  const byGitHubId = computed(() => new Map(cards().map(card => {
    const name = registeredLabel(props.repositories, card.operator_repository_id);
    const context = card.freshness === "fresh" ? name : `${name} · ${t(`home.bbs.${card.freshness}`)}`;
    return [card.repository_id, { operatorId: card.operator_repository_id, name, context }] as const;
  })));
  const waits = computed(() => props.home.owner_waits.flatMap(row => {
    const repository = byGitHubId().get(row.repository_id);
    return repository ? [{ ...row, repository }] : [];
  }));
  const merges = computed(() => props.home.recent_merges.filter(row => byGitHubId().has(row.repository_id)));
  const mismatch = () => cards().length !== props.home.repositories.length;
  const partial = () => cards().some(card => card.freshness !== "fresh" || card.owner_waits === null);
  const summary = () => {
    if (!cards().length) return t("home.bbs.empty");
    if (!mismatch() && operatorLocale() === "en") return props.home.status;
    return t("home.bbs.summary", { count: cards().length, waits: waits().length });
  };
  const waiting = pageOf(waits, 4);
  const repos = pageOf(cards, 6);
  const recent = pageOf(merges, 4);
  const hour = new Date().getHours();
  const greeting = hour < 5 || hour >= 18 ? "home.greeting.evening" : hour < 12 ? "home.greeting.morning" : "home.greeting.afternoon";

  return (
    <View testID="home-bbs" class="gap-4">
      <View class="flex-row items-center gap-4">
        <View class="flex-1 min-w-0 gap-1">
          <Text class="text-xs font-medium text-muted-foreground">{t(greeting)} · BBS</Text>
          <Text role="header" class="text-2xl font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
            {summary()}
          </Text>
          <If when={cards().length > 0 && !mismatch()}>
            <Text class="text-sm text-muted-foreground">{checkTime(props.home.next_check_at)}</Text>
          </If>
        </View>
        <Mascot name={partial() || mismatch() ? "cloud-off" : waits().length ? "buddy-alert" : "buddy-happy"} size={64} />
      </View>
      <If when={mismatch() || partial()}>
        <Alert variant="warning" live>
          <AlertTitle>{mismatch() ? t("home.bbs.changed") : t("home.bbs.partial")}</AlertTitle>
        </Alert>
      </If>
      <If when={waits().length > 0}>
        <Card testID="bbs-waits" size="sm" class="gap-2">
          <CardTitle>{t("home.bbs.waits")}</CardTitle>
          <Each of={waiting.rows()} key={row => `${row.repository_id}:${row.parent}:${row.id}`}>
            {(row) => (
              <View class="gap-2">
                <Separator />
                <View class="flex-row flex-wrap items-center gap-2">
                  <View class="flex-1 min-w-60 gap-1">
                    <Text class="text-sm font-medium text-strong">{row().repository.context}</Text>
                    <Text class="text-sm text-muted-foreground">{waitTarget(row())}</Text>
                  </View>
                  <If
                    when={row().target_kind === "question" && row().category === "ordinary"}
                    else={<Text class="text-sm text-muted-foreground">{t("home.bbs.pane")}</Text>}
                  >
                    <Button
                      size="sm" variant="outline"
                      accessibilityLabel={t("home.bbs.openQuestions", { name: row().repository.name })}
                      onPress={() => props.onOpen(row().repository.operatorId)}
                    >
                      {t("home.bbs.questions")}
                    </Button>
                  </If>
                </View>
              </View>
            )}
          </Each>
          <Pager pages={waiting} section="home.bbs.waits" />
        </Card>
      </If>
      <If when={cards().length > 0}>
        <View class="gap-3">
          <Text role="header" class="text-base font-semibold text-strong">{t("home.bbs.repositories")}</Text>
          <View class="flex-row flex-wrap gap-3">
            <Each of={repos.rows()} key={card => card.operator_repository_id}>
              {(card) => <RepositoryCard card={card()} name={byGitHubId().get(card().repository_id)!.name} onOpen={props.onOpen} />}
            </Each>
          </View>
          <Pager pages={repos} section="home.bbs.repositories" />
        </View>
        <Card size="sm" class="gap-2">
          <CardTitle>{t("home.bbs.merges")}</CardTitle>
          <If when={!merges().length}>
            <Text class="text-sm text-muted-foreground">{t("home.bbs.noMerges")}</Text>
          </If>
          <Each of={recent.rows()} key={row => `${row.repository_id}:${row.parent}:${row.pr}`}>
            {(row) => (
              <View class="gap-2">
                <Separator />
                <View class="flex-row flex-wrap items-center gap-2">
                  <Text class="flex-1 min-w-60 text-sm text-strong">
                    {`${byGitHubId().get(row().repository_id)!.name} · PR #${row().pr} · ${t("board.parent", { number: row().parent })}`}
                  </Text>
                  <Text class="text-xs text-muted-foreground">{clock(row().merged_at)}</Text>
                </View>
              </View>
            )}
          </Each>
          <Pager pages={recent} section="home.bbs.merges" />
        </Card>
      </If>
    </View>
  );
}
