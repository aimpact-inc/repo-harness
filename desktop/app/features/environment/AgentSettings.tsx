import { computed, signal, Text, View } from "nsh";
import type { SetupHostFacts } from "@rh/core/setup/types";
import type { AgentRuntimeSettingsEntryV1, AgentsSettingsV2 } from "@rh/core/board/seats-dispatch/agents-settings";
import { ageWords } from "../../api/reads";
import { WorkerTile } from "../../components/WorkerTile";
import { t, type OperatorMessageKey } from "../../i18n";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  Collapsible,
  Icon,
  Item,
  ItemActions,
  ItemContent,
  ItemTitle,
  Separator,
  Spinner,
  Switch,
} from "../../ui";
import { SettingsSaveBar } from "../settings/SettingsSaveBar";
import {
  formLocked,
  runtimeRowOf,
  setEnabled,
  setReview,
  type AgentsDraft,
  type AgentsSettingsForm,
  type Row,
} from "../settings/settings-api";
import { hostSentenceText } from "../setup/SetupParts";
import { HOST_FAMILY, hostState } from "./environment-view";

type Edit = (change: (draft: AgentsDraft) => AgentsDraft) => void;

function installText(entry: AgentRuntimeSettingsEntryV1): string {
  const { installation } = entry;
  switch (installation.kind) {
    case "available":
      return installation.version ?? t("settings.install.executable");
    case "unsupported":
      return t("settings.install.unsupported", { reason: installation.reason });
    default:
      return t(`settings.install.${installation.kind}`);
  }
}

function ReviewToggle(props: {
  readonly row: Row;
  readonly name: string;
  readonly draft: AgentsDraft;
  readonly locked: boolean;
  readonly onEdit: Edit;
}) {
  const on = () => props.draft.review.includes(props.row.id);
  const enabled = () => props.draft.enabled.includes(props.row.id);
  const unsupported = () => props.row.entry !== null && !props.row.entry.review_supported;
  return (
    <Button
      size="sm"
      variant="outline"
      accessibilityLabel={`${t("settings.use.review")}, ${props.name}`}
      disabled={props.locked || props.row.entry === null || (!on() && (!enabled() || unsupported()))}
      selected={on()}
      onPress={() => props.onEdit((current) => setReview(current, props.row.id, !on()))}
    >
      {t("settings.use.review")}
    </Button>
  );
}

export function EnableSwitch(props: {
  readonly row: Row;
  readonly draft: AgentsDraft;
  readonly locked: boolean;
  readonly onEdit: Edit;
}) {
  const enabled = () => props.draft.enabled.includes(props.row.id);
  const installed = () => props.row.entry?.installation.kind === "available";
  return (
    <If when={installed() || enabled()}>
      <Switch
        checked={enabled()}
        disabled={props.locked || (!enabled() && !installed())}
        accessibilityLabel={t("settings.enable", { runtime: props.row.id })}
        onChange={(on) => props.onEdit((current) => setEnabled(current, props.row.id, on))}
      />
    </If>
  );
}

/** A runtime of the setup check, of the runtime probe, or both. */
interface RuntimeEntry {
  readonly id: string;
  readonly facts: SetupHostFacts | null;
  /** Null while the agent settings are not read. */
  readonly row: Row | null;
}

const installedOf = (entry: RuntimeEntry) => {
  const installation = entry.row?.entry?.installation;
  return installation?.kind === "available" ? installation : null;
};

/** The state of a runtime that needs a badge. */
const markOf = (entry: RuntimeEntry) => {
  const state = stateOf(entry);
  return state === "ok" ? null : state;
};

const stateOf = (entry: RuntimeEntry) =>
  entry.facts === null ? null : hostState(entry.facts, installedOf(entry) !== null);

/** Neither installed nor enabled, so there is nothing to set. A failed probe does not say that. */
function isAbsent(entry: RuntimeEntry, enabled: readonly string[]): boolean {
  if (enabled.includes(entry.id)) return false;
  if (entry.facts !== null) return stateOf(entry) === "missing";
  const kind = entry.row?.entry?.installation.kind;
  return kind === "not_found" || kind === "unsupported";
}

function RuntimeRow(props: { readonly entry: RuntimeEntry; readonly form: AgentsSettingsForm }) {
  const name = () => (props.entry.facts ? t(`setup.host.${props.entry.facts.host}`) : props.entry.id);
  const state = () => stateOf(props.entry);
  const detail = () => {
    const { facts, row } = props.entry;
    if (facts === null) return row?.entry ? installText(row.entry) : t("settings.install.missing");
    return [
      facts.cli_version ?? installedOf(props.entry)?.version ?? null,
      state() === "unused" ? t("console.env.hooks.none") : hostSentenceText(facts),
    ].filter(Boolean).join(" · ");
  };
  const usable = () =>
    installedOf(props.entry) !== null || (props.form.draft()?.enabled.includes(props.entry.id) ?? false);
  return (
    <Item testID={`env-runtime-${props.entry.id}`} size="sm">
      <If
        when={props.entry.facts}
        else={
          <View class="size-7 items-center justify-center rounded-md border border-hairline bg-secondary">
            <Icon name="bot" class="size-4 text-secondary-foreground" />
          </View>
        }
      >
        {(facts) => <WorkerTile family={HOST_FAMILY[facts().host]} label={name()} />}
      </If>
      <ItemContent class="gap-0.5">
        <ItemTitle>
          {name()}
          {/* A runtime that works has no badge. */}
          <If when={markOf(props.entry)}>
            {(mark) => (
              <Badge variant={mark() === "attention" ? "warning" : "outline"}>{t(`console.env.host.${mark()}`)}</Badge>
            )}
          </If>
        </ItemTitle>
        <Text class="text-xs text-muted-foreground">{detail()}</Text>
      </ItemContent>
      <If when={usable() && props.form.draft() ? props.entry.row : null}>
        {(row) => (
          <ItemActions>
            <ReviewToggle
              row={row()}
              name={name()}
              draft={props.form.draft()!}
              locked={formLocked(props.form)}
              onEdit={props.form.edit}
            />
            <EnableSwitch
              row={row()}
              draft={props.form.draft()!}
              locked={formLocked(props.form)}
              onEdit={props.form.edit}
            />
          </ItemActions>
        )}
      </If>
    </Item>
  );
}

function RuntimeRows(props: { readonly entries: readonly RuntimeEntry[]; readonly form: AgentsSettingsForm }) {
  return (
    <Each of={props.entries} key={(entry) => entry.id}>
      {(entry, index) => (
        <View>
          <If when={index() > 0}><Separator /></If>
          <RuntimeRow entry={entry()} form={props.form} />
        </View>
      )}
    </Each>
  );
}

/** Every runtime in one list: its state, whether it is on and whether it reviews. What is not installed is folded. */
export function AgentSettings(props: {
  readonly form: AgentsSettingsForm;
  /** Null while the setup check is not read. */
  readonly hosts: readonly SetupHostFacts[] | null;
}) {
  const absentOpen = signal(false);
  const settings = computed<AgentsSettingsV2 | null>(() => {
    const view = props.form.view();
    return view.kind === "ready" ? view.settings : null;
  });
  const unavailableReason = () => {
    const view = props.form.view();
    return view.kind === "unavailable" ? view.reason : null;
  };
  /** Switches move a saved row only after Save, so a row does not jump into the fold under the pointer. */
  const enabled = () => settings()?.config.enabled ?? [];
  const entries = computed<readonly RuntimeEntry[]>(() => {
    const hosts = props.hosts ?? [];
    const hostIds = new Set<string>(hosts.map((facts) => facts.host));
    const read = settings();
    const probed = read !== null && read.runtimes.status !== "unavailable" ? read.runtimes.entries : null;
    const listed = new Set(probed?.map((entry) => entry.id));
    return [
      ...hosts.map((facts) => ({ id: facts.host, facts, row: runtimeRowOf(props.form, facts.host) })),
      ...(probed ?? [])
        .filter((entry) => !hostIds.has(entry.id))
        .map((entry) => ({ id: entry.id, facts: null, row: { id: entry.id, entry } })),
      // Enabled in the settings, but the runtime list no longer has it.
      ...(probed === null ? [] : enabled())
        .filter((id) => !listed.has(id) && !hostIds.has(id))
        .map((id) => ({ id, facts: null, row: { id, entry: null } })),
    ];
  });
  const present = () => entries().filter((entry) => !isAbsent(entry, enabled()));
  const absent = () => entries().filter((entry) => isAbsent(entry, enabled()));

  return (
    <View class="gap-3">
      <If when={props.form.view().kind === "loading"}>
        <Spinner label={t("settings.pending.title")} />
      </If>
      <If when={unavailableReason()}>
        {(reason) => (
          <Alert variant="destructive">
            <AlertTitle>{t("settings.failed.title")}</AlertTitle>
            <AlertDescription>{t(`settings.reason.${reason()}`)}</AlertDescription>
          </Alert>
        )}
      </If>
      <If when={settings()?.runtimes.status === "unavailable" ? settings()!.runtimes.reason : null}>
        {(reason) => (
          <Alert variant={reason() === "collection_pending" ? "default" : "destructive"}>
            <AlertTitle>{t(`settings.runtimes.unavailable.${reason()}` as OperatorMessageKey)}</AlertTitle>
          </Alert>
        )}
      </If>
      <If when={settings()?.runtimes.status === "stale" && settings()!.runtimes.collected_at !== null ? settings()!.runtimes.reason : null}>
        {(reason) => (
          <Alert variant="warning">
            <AlertTitle>
              {t("settings.runtimes.stale", {
                age: ageWords(settings()!.runtimes.collected_at!, Date.now()),
                reason: t(`settings.runtimes.reason.${reason()}` as OperatorMessageKey),
              })}
            </AlertTitle>
          </Alert>
        )}
      </If>

      <If when={entries().length > 0}>
        <Card testID="env-runtimes" class="gap-0 overflow-hidden p-0">
          <RuntimeRows entries={present()} form={props.form} />
          <If when={absent().length > 0}>
            <View>
              <If when={present().length > 0}><Separator /></If>
              <Collapsible
                open={absentOpen()}
                trigger={
                  <Item
                    testID="env-runtimes-absent"
                    size="sm"
                    expanded={absentOpen()}
                    onPress={() => absentOpen.set(!absentOpen())}
                  >
                    <Icon name={absentOpen() ? "chevron-down" : "chevron-right"} class="size-3.5 text-muted-foreground" />
                    <Text class="text-sm text-muted-foreground">{t("console.env.absent", { count: absent().length })}</Text>
                  </Item>
                }
              >
                <RuntimeRows entries={absent()} form={props.form} />
              </Collapsible>
            </View>
          </If>
        </Card>
      </If>
      <Text class="px-1 text-xs text-muted-foreground">{t("console.env.runtimesUnread")}</Text>
    </View>
  );
}

export function AgentsSaveBar(props: { readonly form: AgentsSettingsForm }) {
  return <SettingsSaveBar testID="save-agents-settings" form={props.form} summary={t("settings.unsaved")} />;
}
