import { cleanup, computed, effect, Scroll, signal, Text, View, type JSX } from "nsh";
import { ageWords, type DocumentationLanguage, type ReportingHost } from "../../api/reads";
import { PENDING_READ_MS } from "../../api/observation";
import type { BotAccessSnapshotV1 } from "@rh/core/operator/bot-access";
import { environmentRepairPrefill } from "@rh/core/operator/environment-chat";
import type { ProjectProfileState } from "@rh/core/workflow/project-profile";
import type { SetupCheck, SetupSnapshotV2 } from "@rh/core/setup/types";
import { CommandLine } from "../../components/CommandLine";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
import {
  Button,
  Collapsible,
  Icon,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
  type IconName,
} from "../../ui";
import { createQuotaController, type QuotaController } from "../board/quota-api";
import {
  createSeatOverridesController,
  createSeatsSettingsForm,
  type SeatOverridesController,
  type SeatsSettingsForm,
} from "../board/seats-api";
import { SeatsSection } from "../board/SeatsPage";
import { BotAccessSection } from "../bots/BotAccessSection";
import { createBotAccess } from "../bots/bots-api";
import { createAgentsSettingsForm, type AgentsSettingsForm } from "../settings/settings-api";
import { DocumentationLanguageControl } from "./DocumentationLanguageControl";
import { PmConfigurationControl } from "./PmConfigurationControl";
import { ProjectProfileControl } from "./ProjectProfileControl";
import { EnvironmentChat } from "./EnvironmentChat";
import { EnvironmentOverview } from "./EnvironmentOverview";
import {
  createEnvironmentChat,
  environmentChatPorts,
  environmentChatRuntimes,
  type EnvironmentChatController,
} from "./environment-chat-api";
import {
  createFixedChecks,
  environmentHeadline,
  extraRows,
  handedChecks,
  seatRows,
  type EnvironmentDetail,
} from "./environment-view";
import { HooksSection } from "../setup/HooksSection";
import { checkWords, type CheckRepair } from "../setup/SetupParts";
import {
  FleetCard,
  QuotaSectionCard,
  readySetup,
  ReportingLanguageCard,
  SetupFreshness,
  SetupNotice,
} from "../setup/SetupSections";
import { SkillsSection } from "../setup/SkillsSection";

export interface EnvironmentPageProps {
  readonly snapshot: SetupSnapshotV2 | null;
  readonly loading: boolean;
  readonly failedReason: string | null;
  readonly refreshFailed: boolean;
  /** The repository of the title bar's switch; its project profile and documentation language show in the repository settings. */
  readonly repository: { readonly id: string; readonly label: string } | null;
  /** Registry rows whose paths no longer exist. */
  readonly staleRegistrations: number;
  readonly origin: string | null;
  readonly refreshTick: number;
  readonly agentsForm?: AgentsSettingsForm;
  readonly seatsForm?: SeatsSettingsForm;
  readonly seatOverrides?: SeatOverridesController;
  readonly quota?: QuotaController;
  readonly initialReportingHosts?: readonly ReportingHost[];
  readonly initialBotAccess?: BotAccessSnapshotV1;
  readonly initialDocumentationLanguage?: DocumentationLanguage | null;
  readonly initialProjectProfile?: ProjectProfileState;
  /** The environment chat; tests inject one with fixed ports. */
  readonly chat?: EnvironmentChatController;
}

const DETAIL_TITLE: Readonly<Record<EnvironmentDetail, OperatorMessageKey>> = {
  seats: "console.env.seats",
  skills: "console.env.skills",
  hooks: "console.env.hooks",
  notify: "console.env.notify",
  repository: "environment.repository",
};

/** The overview or one settings area. Each has its own `Scroll`, so it opens at its top. */
function EnvironmentPanel(props: { readonly id: "overview" | EnvironmentDetail; readonly children?: JSX.Element }) {
  return (
    <Scroll
      testID={`environment-block-${props.id}`}
      class="flex-1 min-h-0"
      contentClass="px-8 pt-2 pb-12 gap-4"
    >
      {props.children}
    </Scroll>
  );
}

/** Registry rows whose paths no longer exist, and the two `rh fleet prune` commands that remove them. */
function StaleRegistrations(props: { readonly count: number }) {
  const open = signal(false);
  return (
    <Collapsible
      open={open()}
      class="gap-2"
      trigger={
        <Item
          testID="stale-registrations"
          size="sm"
          variant="muted"
          expanded={open()}
          onPress={() => open.set(!open())}
        >
          <ItemMedia variant="icon">
            <Icon name="folder-git-2" class="size-4 text-muted-foreground" />
          </ItemMedia>
          <ItemContent class="gap-0.5">
            <ItemTitle>{t("repositories.stale", { count: props.count })}</ItemTitle>
            <ItemDescription class="text-xs">{t("repositories.staleReason")}</ItemDescription>
          </ItemContent>
          <ItemActions>
            <Icon name={open() ? "chevron-down" : "chevron-right"} class="size-3.5 text-muted-foreground" />
          </ItemActions>
        </Item>
      }
    >
      <View class="gap-2 pl-12 pr-4 pb-2">
        <Text class="text-xs text-muted-foreground">{t("repositories.staleBody")}</Text>
        <CommandLine command="rh fleet prune" />
        <Text class="text-sm text-danger-text">{t("repositories.staleApply")}</Text>
        <CommandLine command="rh fleet prune --apply --expected-revision <digest>" />
      </View>
    </Collapsible>
  );
}

/**
 * The local agent environment: one overview, the settings area that a row opens, and the environment chat on the right.
 * Each `needs_agent` check has an Ask agent to fix button that fills the chat input; only Send posts it. The settings
 * forms belong to the page, so an unsaved edit survives a visit to another area.
 */
export function EnvironmentPage(props: EnvironmentPageProps) {
  const detail = signal<EnvironmentDetail | null>(null);
  const sharedSaves = signal(0);
  const pendingReads = signal(0);
  const pendingTick = () => props.refreshTick + pendingReads();
  const agentsForm =
    props.agentsForm ??
    createAgentsSettingsForm(
      () => props.origin,
      pendingTick,
      sharedSaves,
      () => true,
    );
  const seatsForm =
    props.seatsForm ??
    createSeatsSettingsForm(
      () => props.origin,
      () => props.refreshTick,
      agentsForm.saves,
      () => true,
    );
  const seatOverrides =
    props.seatOverrides ??
    createSeatOverridesController(
      () => props.origin,
      () => props.refreshTick,
      () => seatsForm.saves() + agentsForm.saves(),
      () => true,
    );
  const quota =
    props.quota ??
    createQuotaController(
      () => props.origin,
      () => (props.origin ? `${props.origin}:${props.refreshTick}` : null),
    );
  const botAccess = createBotAccess(() => props.origin, pendingTick, props.initialBotAccess);
  // The runtime probe and the Bot access collector start with the service: the page reads again until both ended once.
  effect(() => {
    const agents = agentsForm.view();
    const access = botAccess();
    const waiting =
      (agents.kind === "ready" && agents.settings.runtimes.reason === "collection_pending") ||
      (access.kind === "unavailable" && access.reason === "bot_access_pending");
    pendingReads();
    if (!props.origin || !waiting) return;
    const timer = setTimeout(() => pendingReads.set(pendingReads() + 1), PENDING_READ_MS);
    return () => clearTimeout(timer);
  });

  const setup = computed(() => readySetup(props.snapshot));

  const chat =
    props.chat ??
    createEnvironmentChat(
      environmentChatPorts(() => props.origin),
      () => environmentChatRuntimes(agentsForm),
    );
  if (!props.chat) cleanup(() => chat.dispose());

  const fixedChecks = createFixedChecks();
  const fixed = computed(() => fixedChecks(chat.rechecks(), setup()?.collected_at ?? null));
  const handed = computed(() => {
    const read = chat.view();
    return handedChecks(read?.state === "ok" ? read.view : null);
  });
  const repair: CheckRepair = {
    onRepair: (check: SetupCheck) =>
      chat.prefill(
        environmentRepairPrefill(check, {
          issue: t("environment.chat.prefill.issue"),
          expected: t("environment.chat.prefill.expected"),
          command: t("environment.chat.prefill.command"),
          expected_text: t("environment.chat.prefill.expectedText"),
        }),
        { action_id: check.id, title: checkWords(check.id) },
      ),
    recheck: (checkId: string) => chat.rechecks().get(checkId) ?? null,
    fixed: (checkId: string) => fixed().has(checkId),
  };

  const headline = () =>
    environmentHeadline({
      checks: setup()?.checks ?? null,
      pending: props.loading,
      fixed: fixed(),
      handed: handed(),
    });
  const checkedAt = () => {
    const at = setup()?.collected_at;
    return at ? t("console.env.checked", { age: ageWords(at, Date.now()) }) : null;
  };
  const seats = computed(() => {
    const read = seatsForm.view();
    if (read.kind !== "ready") return null;
    const overrides = seatOverrides.view();
    return seatRows(read.settings, overrides.kind === "ready" ? overrides.response.overrides : {});
  });
  const notice = (icon: IconName) => (
    <SetupNotice snapshot={props.snapshot} loading={props.loading} failedReason={props.failedReason} icon={icon} />
  );

  return (
    <View testID="environment-page" class="flex-1 min-h-0">
      <View class="px-8 pt-6 pb-4 gap-4">
        <View class="flex-row flex-wrap items-center gap-3">
          <If
            when={detail()}
            else={
              <View class="flex-1 min-w-60 gap-1">
                <Text class="text-xs font-medium text-muted-foreground">
                  {[t("console.env.title"), checkedAt()].filter(Boolean).join(" · ")}
                </Text>
                <Text role="header" class="text-2xl font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
                  {headline()}
                </Text>
              </View>
            }
          >
            {(id) => (
              <View class="flex-1 min-w-60 items-start gap-1">
                <Button testID="environment-back" size="sm" variant="ghost" class="-ml-2" onPress={() => detail.set(null)}>
                  <Icon name="chevron-left" />
                  {t("nav.environment")}
                </Button>
                <Text role="header" class="text-2xl font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
                  {t(DETAIL_TITLE[id()])}
                </Text>
              </View>
            )}
          </If>
          <Button
            testID="environment-chat-open"
            variant="outline"
            size="sm"
            expanded={chat.open()}
            onPress={() => chat.setOpen(!chat.open())}
          >
            <Icon name="bot" />
            {t(chat.open() ? "console.env.chatClose" : "console.env.chatOpen")}
          </Button>
        </View>
        <SetupFreshness snapshot={props.snapshot} refreshFailed={props.refreshFailed} />
      </View>

      <View class="flex-1 min-h-0 flex-row">
        <View class="flex-1 min-w-0">
          <If when={detail() === null}>
            <EnvironmentPanel id="overview">
              {notice("wrench")}
              <EnvironmentOverview
                setup={setup()}
                repair={repair}
                agentsForm={agentsForm}
                seats={seats()}
                extras={extraRows(setup(), botAccess())}
                repositoryLabel={props.repository?.label ?? null}
                staleRegistrations={props.staleRegistrations}
                onOpen={(next) => detail.set(next)}
              />
            </EnvironmentPanel>
          </If>

          <If when={detail() === "seats"}>
            <EnvironmentPanel id="seats">
              <SeatsSection
                form={seatsForm}
                overrides={seatOverrides}
                agents={agentsForm}
                setup={setup()}
                quota={quota}
              />
              <FleetCard setup={setup()} />
              <QuotaSectionCard quota={quota} />
            </EnvironmentPanel>
          </If>

          <If when={detail() === "skills"}>
            <EnvironmentPanel id="skills">
              {notice("sparkles")}
              <SkillsSection setup={setup()} repair={repair} />
            </EnvironmentPanel>
          </If>

          <If when={detail() === "hooks"}>
            <EnvironmentPanel id="hooks">
              {notice("wrench")}
              <HooksSection setup={setup()} />
            </EnvironmentPanel>
          </If>

          <If when={detail() === "notify"}>
            <EnvironmentPanel id="notify">
              <BotAccessSection access={botAccess()} />
            </EnvironmentPanel>
          </If>

          <If when={detail() === "repository"}>
            <EnvironmentPanel id="repository">
              <If when={props.repository}>
                {(repo) => (
                  <ProjectProfileControl
                    origin={props.origin}
                    repositoryId={repo().id}
                    repositoryLabel={repo().label}
                    refreshTick={props.refreshTick}
                    initialProfile={props.initialProjectProfile}
                  />
                )}
              </If>
              <If when={props.repository}>
                {(repo) => <PmConfigurationControl origin={props.origin} repositoryId={repo().id} repositoryLabel={repo().label} />}
              </If>
              <ReportingLanguageCard
                origin={props.origin}
                refreshTick={props.refreshTick}
                initialHosts={props.initialReportingHosts}
              />
              <If when={props.repository}>
                {(repo) => (
                  <DocumentationLanguageControl
                    origin={props.origin}
                    repositoryId={repo().id}
                    repositoryLabel={repo().label}
                    refreshTick={props.refreshTick}
                    initialLanguage={props.initialDocumentationLanguage}
                  />
                )}
              </If>
              <If when={props.staleRegistrations > 0}>
                <StaleRegistrations count={props.staleRegistrations} />
              </If>
            </EnvironmentPanel>
          </If>
        </View>

        <If when={chat.open()}>
          <EnvironmentChat chat={chat} agentsForm={agentsForm} />
        </If>
      </View>
    </View>
  );
}
