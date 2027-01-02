import { environmentFixedChecks } from "@rh/core/operator/environment-chat";
import { cleanup, computed, effect, Scroll, signal, Text, View, type JSX } from "nsh";
import { ageWords, type DocumentationLanguage, type ReportingHost } from "../../api/reads";
import { PENDING_READ_MS } from "../../api/observation";
import type { BotAccessSnapshotV1 } from "@rh/core/operator/bot-access";
import { environmentRepairPrefill } from "@rh/core/operator/environment-chat";
import type { ProjectProfileState } from "@rh/core/workflow/project-profile";
import type { SetupCheck, SetupSnapshotV4 } from "@rh/core/setup/types";
import { StatusMark } from "../../components/StatusMark";
import type { WorkspaceLocation } from "../../api/location";
import { t, type OperatorMessageKey } from "../../i18n";
import { PageHeader } from "../../components/PageHeader";
import {
  Button,
  Icon,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarSeparator,
  Tooltip,
  type IconName,
} from "../../ui";
import { createQuotaController, type QuotaController } from "../board/quota-api";
import {
  createSeatOverridesController,
  createSeatsSettingsForm,
  type SeatOverridesController,
  type SeatsSettingsForm,
} from "../board/seats-api";
import { SeatsSaveBar, SeatsSection } from "../board/SeatsPage";
import { BotAccessSection } from "../bots/BotAccessSection";
import { createBotAccess } from "../bots/bots-api";
import { createAgentsSettingsForm, type AgentsSettingsForm } from "../settings/settings-api";
import { AgentSettings, AgentsSaveBar } from "./AgentSettings";
import { createMachinesController, MachinesSection, onlineCount, type MachinesController } from "./MachinesSection";
import { DocumentationLanguageControl } from "./DocumentationLanguageControl";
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
  ENVIRONMENT_AREAS,
  environmentHeadline,
  handedChecks,
  hooksState,
  isReminder,
  notifyState,
  type EnvironmentArea,
} from "./environment-view";
import { HooksSection } from "../setup/HooksSection";
import { checkWords, type CheckRepair } from "../setup/SetupParts";
import {
  QuotaSectionCard,
  readySetup,
  ReportingLanguageCard,
  SetupFreshness,
  SetupNotice,
} from "../setup/SetupSections";

export interface EnvironmentPageProps {
  readonly snapshot: SetupSnapshotV4 | null;
  readonly loading: boolean;
  readonly failedReason: string | null;
  readonly refreshFailed: boolean;
  /** The repository of the title bar's switch; its project profile and documentation language show in the repository settings. */
  readonly repository: { readonly id: string; readonly label: string } | null;
  /** Registry rows whose paths no longer exist. */
  readonly staleRegistrations: number;
  readonly origin: string | null;
  readonly refreshTick: number;
  readonly onOpenTools?: () => void;
  readonly agentsForm?: AgentsSettingsForm;
  readonly seatsForm?: SeatsSettingsForm;
  readonly seatOverrides?: SeatOverridesController;
  readonly quota?: QuotaController;
  /** The address of the page. Its `item` names the area to open. */
  readonly place?: WorkspaceLocation;
  readonly machines?: MachinesController;
  readonly initialReportingHosts?: readonly ReportingHost[];
  readonly initialBotAccess?: BotAccessSnapshotV1;
  readonly initialDocumentationLanguage?: DocumentationLanguage | null;
  readonly initialProjectProfile?: ProjectProfileState;
  /** The environment chat; tests inject one with fixed ports. */
  readonly chat?: EnvironmentChatController;
  readonly onRepairCheck?: (check:SetupCheck)=>Promise<boolean|{readonly text:string;readonly inspectOnly:boolean}>;
  readonly repairState?: { readonly id:string; readonly state:"running"|"passed"|"unavailable"; readonly collectedAt:string|null } | null;
}

const AREA: Readonly<Record<EnvironmentArea, { readonly title: OperatorMessageKey; readonly icon: IconName }>> = {
  overview: { title: "console.env.overview", icon: "wrench" },
  machines: { title: "machines.title", icon: "monitor" },
  agents: { title: "console.env.runtimes", icon: "bot" },
  seats: { title: "console.env.seats", icon: "users-round" },
  quota: { title: "setup.quota.title", icon: "gauge" },
  hooks: { title: "console.env.hooks", icon: "plug" },
  notify: { title: "console.env.notify", icon: "bell" },
  repository: { title: "environment.repository", icon: "folder-git-2" },
};

/** One area. It has its own `Scroll`, so it opens at its top; `foot` stays in view below it. */
function EnvironmentPanel(props: {
  readonly id: EnvironmentArea;
  readonly foot?: JSX.Element;
  readonly children?: JSX.Element;
}) {
  return (
    <View class="flex-1 min-h-0">
      <Scroll testID={`environment-block-${props.id}`} class="flex-1 min-h-0" contentClass="px-8 pt-1 pb-10">
        <View class="w-full max-w-3xl gap-4">{props.children}</View>
      </Scroll>
      {props.foot}
    </View>
  );
}

/**
 * The local agent environment: the list of areas at the left, the chosen area, and the environment chat on the right.
 * Each `needs_agent` check has an Ask agent to fix button that fills the chat input; only Send posts it. The settings
 * forms belong to the page, so an unsaved edit survives a visit to another area.
 */
export function EnvironmentPage(props: EnvironmentPageProps) {
  const area = signal<EnvironmentArea>("overview");
  effect(() => {
    const wanted = ENVIRONMENT_AREAS.flat().find((id) => id === props.place?.item);
    if (wanted) area.set(wanted);
  });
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
  // The load of the machine is a reading of one moment, so it is read when the area opens and on Refresh.
  const machines =
    props.machines ??
    createMachinesController(
      () => props.origin,
      () => (props.origin && area() === "machines" ? `${props.origin}:${props.refreshTick}` : null),
    );
  const botAccess = createBotAccess(() => props.origin, pendingTick, props.initialBotAccess);
  // The runtime probe and the Bot access collector start with the service: the page reads again until both ended once.
  effect(() => {
    const agents = agentsForm.view();
    const access = botAccess();
    const waiting =
      (!props.agentsForm && agents.kind === "ready" && agents.settings.runtimes.reason === "collection_pending") ||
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

  const fixed = computed(() => environmentFixedChecks(chat.rechecks(), setup()?.collected_at ?? null));
  const handed = computed(() => {
    const read = chat.view();
    return handedChecks(!chat.historyMode() && read?.state === "ok" ? read.view : null);
  });
  const repair: CheckRepair = {
    direct:props.onRepairCheck!==undefined,
    onRepair: (check: SetupCheck) => {void (async()=>{
      const result=props.onRepairCheck?await props.onRepairCheck(check):false;
      if(result===true)return;
      if(typeof result==="object"){
        chat.prefill(result.text,result.inspectOnly?null:{action_id:check.id,title:checkWords(check.id)});return;
      }
      chat.prefill(
        environmentRepairPrefill(check, {
          issue: t("environment.chat.prefill.issue"),
          expected: t("environment.chat.prefill.expected"),
          command: t("environment.chat.prefill.command"),
          expected_text: t("environment.chat.prefill.expectedText"),
        }),
        { action_id: check.id, title: checkWords(check.id) },
      );
    })();},
    blocked: (checkId) => props.repairState?.state === "running",
    recheck: (checkId: string) => {
      const direct=props.repairState;
      if(direct?.id===checkId&&direct.state!=="passed")return direct.state;
      if(direct?.id===checkId&&direct.state==="passed"&&direct.collectedAt&&Date.parse(direct.collectedAt)>Date.parse(setup()?.collected_at??""))return "passed";
      const state = chat.rechecks().get(checkId)?.state ?? null;
      return state === "passed" && !fixed().has(checkId) ? null : state;
    },
    fixed: (checkId: string) => fixed().has(checkId)|| (props.repairState?.id===checkId&&props.repairState.state==="passed"&&props.repairState.collectedAt!==null&&Date.parse(props.repairState.collectedAt)>Date.parse(setup()?.collected_at??"")),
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
  const toFix = () => (setup()?.checks ?? []).filter((check) => !isReminder(check) && !fixed().has(check.id)).length;
  const hooks = computed(() => hooksState(setup()));
  const notify = computed(() => notifyState(botAccess()));
  const unsaved = (id: EnvironmentArea) =>
    (id === "agents" && agentsForm.request() !== null) || (id === "seats" && seatsForm.request() !== null);
  /** The state in words of an area that needs the owner; null for the others. */
  const attention = (id: EnvironmentArea): string | null => {
    if (id === "hooks" || id === "notify") {
      const state = id === "hooks" ? hooks() : notify();
      return state.tone === "warning" ? state.value : null;
    }
    return unsaved(id) ? t("settings.unsaved") : null;
  };
  const subtitle = () => {
    switch (area()) {
      case "overview":
        return [t("console.env.title"), checkedAt()].filter(Boolean).join(" · ");
      case "machines": {
        const read = machines.view();
        return read.kind === "ready" ? t("machines.online", { count: onlineCount(read.report) }) : null;
      }
      case "agents":
        return t("console.env.runtimesLead");
      case "hooks":
        return hooks().value;
      case "notify":
        return notify().value;
      case "repository":
        return props.repository?.label ?? t("console.env.noRepository");
      default:
        return null;
    }
  };
  const notice = (icon: IconName) => (
    <SetupNotice snapshot={props.snapshot} loading={props.loading} failedReason={props.failedReason} icon={icon} />
  );

  const renderArea = (id: EnvironmentArea) => (
    <SidebarMenuButton
      testID={`environment-open-${id}`}
      icon={AREA[id].icon}
      isActive={area() === id}
      accessibilityLabel={[
        t(AREA[id].title),
        id === "overview" && toFix() > 0 ? t("console.env.toFix", { fix: toFix() }) : attention(id),
      ].filter(Boolean).join(", ")}
      onPress={() => area.set(id)}
    >
      <Text
        class={area() === id
          ? "flex-1 min-w-0 line-clamp-1 text-sm font-medium text-sidebar-accent-foreground"
          : "flex-1 min-w-0 line-clamp-1 text-sm text-sidebar-foreground"}
      >
        {t(AREA[id].title)}
      </Text>
      <If when={id === "overview" && toFix() > 0}>
        <SidebarMenuBadge>{String(toFix())}</SidebarMenuBadge>
      </If>
      <If when={attention(id)}>
        {(words) => (
          <Tooltip content={words()} placement="right">
            <View testID={`environment-mark-${id}`}>
              <If when={unsaved(id)} else={<StatusMark tone="warning" />}>
                <Icon name="pencil" class="size-3.5 text-muted-foreground" />
              </If>
            </View>
          </Tooltip>
        )}
      </If>
    </SidebarMenuButton>
  );

  return (
    <View testID="environment-page" class="flex-1 min-h-0 flex-row">
      <View testID="environment-areas" class="w-44 shrink-0 border-r border-hairline px-2 py-4">
        <Each of={ENVIRONMENT_AREAS} key={(group) => group[0]}>
          {(group, index) => (
            <View>
              <If when={index() > 0}><SidebarSeparator class="my-2" /></If>
              <SidebarMenu>{group().map((id) => renderArea(id))}</SidebarMenu>
            </View>
          )}
        </Each>
      </View>

      <View class="flex-1 min-w-0">
        <View class="px-8 pt-5 pb-4 gap-3">
          <PageHeader
            title={area() === "overview" ? headline() : t(AREA[area()].title)}
            subtitle={subtitle()}
            actions={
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
            }
          />
          <SetupFreshness snapshot={props.snapshot} refreshFailed={props.refreshFailed} />
        </View>

        <View class="flex-1 min-h-0 flex-row">
          <View class="flex-1 min-w-0">
            <If when={area() === "overview"}>
              <EnvironmentPanel id="overview">
                {notice("wrench")}
                <EnvironmentOverview
                  setup={setup()}
                  repair={repair}
                  staleRegistrations={props.staleRegistrations}
                  onOpenTools={props.onOpenTools}
                />
              </EnvironmentPanel>
            </If>

            <If when={area() === "machines"}>
              <EnvironmentPanel id="machines"><MachinesSection machines={machines} /></EnvironmentPanel>
            </If>

            <If when={area() === "agents"}>
              <EnvironmentPanel id="agents" foot={<AgentsSaveBar form={agentsForm} />}>
                {notice("bot")}
                <AgentSettings form={agentsForm} hosts={setup()?.hosts ?? null} />
                <ReportingLanguageCard
                  origin={props.origin}
                  refreshTick={props.refreshTick}
                  initialHosts={props.initialReportingHosts}
                />
              </EnvironmentPanel>
            </If>

            <If when={area() === "seats"}>
              {/* A seat can turn on a runtime that is off, so the edits of the agents save here too. */}
              <EnvironmentPanel id="seats" foot={<><AgentsSaveBar form={agentsForm} /><SeatsSaveBar form={seatsForm} /></>}>
                <SeatsSection form={seatsForm} overrides={seatOverrides} agents={agentsForm} quota={quota} />
              </EnvironmentPanel>
            </If>

            <If when={area() === "quota"}>
              <EnvironmentPanel id="quota"><QuotaSectionCard quota={quota} /></EnvironmentPanel>
            </If>

            <If when={area() === "hooks"}>
              <EnvironmentPanel id="hooks">
                {notice("wrench")}
                <HooksSection setup={setup()} />
              </EnvironmentPanel>
            </If>

            <If when={area() === "notify"}>
              <EnvironmentPanel id="notify"><BotAccessSection access={botAccess()} /></EnvironmentPanel>
            </If>

            <If when={area() === "repository"}>
              <EnvironmentPanel id="repository">
                <If when={props.repository}>
                  {(repo) => (
                    <>
                      <ProjectProfileControl
                        origin={props.origin}
                        repositoryId={repo().id}
                        refreshTick={props.refreshTick}
                        initialProfile={props.initialProjectProfile}
                      />
                      <DocumentationLanguageControl
                        origin={props.origin}
                        repositoryId={repo().id}
                        refreshTick={props.refreshTick}
                        initialLanguage={props.initialDocumentationLanguage}
                      />
                    </>
                  )}
                </If>
              </EnvironmentPanel>
            </If>
          </View>

          <If when={chat.open()}>
            <EnvironmentChat chat={chat} agentsForm={agentsForm} />
          </If>
        </View>
      </View>
    </View>
  );
}
