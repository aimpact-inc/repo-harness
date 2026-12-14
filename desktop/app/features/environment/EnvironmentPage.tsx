import { cleanup, computed, Scroll, signal, Text, View, type JSX, type Signal } from "nsh";
import type { DocumentationLanguage, ReportingHost } from "../../api/reads";
import type { BotAccessSnapshotV1 } from "@rh/core/operator/bot-access";
import { environmentRepairPrefill } from "@rh/core/operator/environment-chat";
import type { ProjectProfileState } from "@rh/core/workflow/project-profile";
import type { SetupCheck, SetupSnapshotV2 } from "@rh/core/setup/types";
import { CommandLine } from "../../components/CommandLine";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
import {
  Collapsible,
  Icon,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
  Tabs,
  TabsList,
  TabsTrigger,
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
import { createAgentsSettingsForm, type AgentsSettingsForm } from "../settings/settings-api";
import { DocumentationLanguageControl } from "./DocumentationLanguageControl";
import { ProjectProfileControl } from "./ProjectProfileControl";
import { EnvironmentChat } from "./EnvironmentChat";
import {
  createEnvironmentChat,
  environmentChatPorts,
  environmentChatRuntimes,
  type EnvironmentChatController,
} from "./environment-chat-api";
import {
  FleetCard,
  HooksSection,
  QuotaSectionCard,
  readySetup,
  ReportingLanguageCard,
  RuntimeSection,
  SetupFreshness,
  SetupNotice,
  SkillsSection,
} from "../setup/SetupSections";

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
  /** Whether the chat panel shows; the title bar's Agent chat button sets it. */
  readonly chatOpen?: Signal<boolean>;
  /** The environment chat; tests inject one with fixed ports. */
  readonly chat?: EnvironmentChatController;
}

const TABS = [
  { id: "runtime", title: "environment.runtime" },
  { id: "seats", title: "seats.title" },
  { id: "skills-hooks", title: "environment.skillsHooks" },
  { id: "mcp-notify", title: "environment.mcpNotify" },
  { id: "repository", title: "environment.repository" },
] as const satisfies readonly { readonly id: string; readonly title: OperatorMessageKey }[];

type EnvironmentTab = (typeof TABS)[number]["id"];

/** The content of one tab. Each has its own `Scroll`, so a tab opens at its top. */
function EnvironmentPanel(props: { readonly id: EnvironmentTab; readonly children?: JSX.Element }) {
  return (
    <Scroll
      testID={`environment-block-${props.id}`}
      class="flex-1 min-h-0"
      contentClass="px-8 pt-6 pb-12 gap-4 max-w-6xl"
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
 * The machine and repository environment, one tab per area, with the
 * environment chat panel (G40) on its right. Each `needs_agent` check has an
 * Ask agent to fix button that fills the chat input; only Send posts it. The
 * settings forms belong to the page, so an unsaved edit survives a tab change.
 * Only the tabs that read the setup snapshot show its wait and failure.
 * Worktree cleanup runs in the terminal: `rh worktrees list` prints each
 * worktree's size and the `rh worktrees clean` command of its green worktrees.
 */
export function EnvironmentPage(props: EnvironmentPageProps) {
  const tab = signal<EnvironmentTab>("runtime");
  const sharedSaves = signal(0);
  const agentsForm =
    props.agentsForm ??
    createAgentsSettingsForm(
      () => props.origin,
      () => props.refreshTick,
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

  const setup = computed(() => readySetup(props.snapshot));

  const chat =
    props.chat ??
    createEnvironmentChat(
      environmentChatPorts(() => props.origin),
      () => environmentChatRuntimes(agentsForm.base()?.enabled ?? null),
      props.chatOpen,
    );
  if (!props.chat) cleanup(() => chat.dispose());
  const repair = {
    onRepair: (check: SetupCheck) =>
      chat.prefill(
        environmentRepairPrefill(check, {
          issue: t("environment.chat.prefill.issue"),
          expected: t("environment.chat.prefill.expected"),
          command: t("environment.chat.prefill.command"),
          expected_text: t("environment.chat.prefill.expectedText"),
        }),
        { action_id: check.id, title: check.title },
      ),
    recheck: (checkId: string) => chat.rechecks().get(checkId) ?? null,
  };

  return (
    <View testID="environment-page" class="flex-1 min-h-0 flex-row">
      <View class="flex-1 min-w-0">
        <View class="px-8 pt-6 gap-4 max-w-6xl">
          <Text role="header" class="text-xl font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
            {t("nav.environment")}
          </Text>
          <Tabs value={tab()} onValueChange={(next) => tab.set(next as EnvironmentTab)}>
            <TabsList accessibilityLabel={t("nav.environment")}>
              <Each of={TABS} key={(entry) => entry.id}>
                {(entry) => (
                  <TabsTrigger testID={`environment-tab-${entry().id}`} value={entry().id}>
                    {t(entry().title)}
                  </TabsTrigger>
                )}
              </Each>
            </TabsList>
          </Tabs>
          <SetupFreshness snapshot={props.snapshot} refreshFailed={props.refreshFailed} />
        </View>

        <If when={tab() === "runtime"}>
          <EnvironmentPanel id="runtime">
            <SetupNotice
              snapshot={props.snapshot}
              loading={props.loading}
              failedReason={props.failedReason}
              icon="bot"
            />
            <RuntimeSection setup={setup()} agentsForm={agentsForm} repair={repair} />
          </EnvironmentPanel>
        </If>

        <If when={tab() === "seats"}>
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

        <If when={tab() === "skills-hooks"}>
          <EnvironmentPanel id="skills-hooks">
            <SetupNotice
              snapshot={props.snapshot}
              loading={props.loading}
              failedReason={props.failedReason}
              icon="sparkles"
            />
            <SkillsSection setup={setup()} repair={repair} />
            <HooksSection setup={setup()} />
          </EnvironmentPanel>
        </If>

        <If when={tab() === "mcp-notify"}>
          <EnvironmentPanel id="mcp-notify">
            <BotAccessSection
              origin={props.origin}
              refreshTick={props.refreshTick}
              initialAccess={props.initialBotAccess}
            />
          </EnvironmentPanel>
        </If>

        <If when={tab() === "repository"}>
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
            <View testID="reclaimable-space" class="gap-2 pt-4">
              <Text role="header" accessibilityLevel={2} class="text-base font-semibold text-strong">
                {t("environment.reclaimableSpace")}
              </Text>
              <CommandLine command="rh worktrees list" />
            </View>
          </EnvironmentPanel>
        </If>
      </View>

      <If when={chat.open()}>
        <EnvironmentChat chat={chat} />
      </If>
    </View>
  );
}
