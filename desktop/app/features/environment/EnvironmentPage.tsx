import { computed, Scroll, signal, Text, View, type JSX } from "nsh";
import type { ReportingHost } from "../../api/reads";
import type { AntigravityAcpStatusV1 } from "@rh/core/operator/antigravity-acp";
import type { BotAccessSnapshotV1 } from "@rh/core/operator/bot-access";
import type { SetupSnapshotV2 } from "@rh/core/setup/types";
import { CommandLine } from "../../components/CommandLine";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
import { Separator } from "../../ui";
import { AntigravityAcpSection } from "../antigravity-acp/AntigravityAcpSection";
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
  readonly origin: string | null;
  readonly refreshTick: number;
  readonly agentsForm?: AgentsSettingsForm;
  readonly seatsForm?: SeatsSettingsForm;
  readonly seatOverrides?: SeatOverridesController;
  readonly quota?: QuotaController;
  readonly initialReportingHosts?: readonly ReportingHost[];
  readonly initialAcpStatus?: AntigravityAcpStatusV1;
  readonly initialBotAccess?: BotAccessSnapshotV1;
}

function EnvironmentBlock(props: {
  readonly id: string;
  readonly title: OperatorMessageKey;
  readonly children?: JSX.Element;
}) {
  return (
    <View testID={`environment-block-${props.id}`} class="gap-4">
      <Text
        role="header"
        accessibilityLevel={2}
        class="text-base font-semibold text-strong"
        style={{ fontFamily: FONT_DISPLAY }}
      >
        {t(props.title)}
      </Text>
      {props.children}
    </View>
  );
}

/**
 * The machine and repository environment on one page, in six blocks:
 * runtime, seats, skills and hooks, MCP and notifications, repository settings
 * and reclaimable space. Only the blocks that read the setup snapshot show its
 * wait and failure. Worktree cleanup runs in the terminal: `rh worktrees list`
 * prints each worktree's size and the `rh worktrees clean` command of its
 * green worktrees.
 */
export function EnvironmentPage(props: EnvironmentPageProps) {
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

  return (
    <Scroll testID="environment-page" class="flex-1" contentClass="px-8 pt-6 pb-12 gap-8 max-w-6xl">
      <View class="gap-4">
        <Text role="header" class="text-xl font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
          {t("nav.environment")}
        </Text>
        <Separator />
      </View>

      <SetupFreshness snapshot={props.snapshot} refreshFailed={props.refreshFailed} />

      <EnvironmentBlock id="runtime" title="environment.runtime">
        <SetupNotice
          snapshot={props.snapshot}
          loading={props.loading}
          failedReason={props.failedReason}
          icon="bot"
        />
        <RuntimeSection setup={setup()} agentsForm={agentsForm} />
        <AntigravityAcpSection
          origin={props.origin}
          refreshTick={props.refreshTick}
          initialStatus={props.initialAcpStatus}
        />
      </EnvironmentBlock>

      <EnvironmentBlock id="seats" title="seats.title">
        <SeatsSection
          form={seatsForm}
          overrides={seatOverrides}
          agents={agentsForm}
          setup={setup()}
          quota={quota}
        />
        <FleetCard setup={setup()} />
        <QuotaSectionCard quota={quota} />
      </EnvironmentBlock>

      <EnvironmentBlock id="skills-hooks" title="environment.skillsHooks">
        <SetupNotice
          snapshot={props.snapshot}
          loading={props.loading}
          failedReason={props.failedReason}
          icon="sparkles"
        />
        <SkillsSection setup={setup()} />
        <HooksSection setup={setup()} />
      </EnvironmentBlock>

      <EnvironmentBlock id="mcp-notify" title="environment.mcpNotify">
        <BotAccessSection
          origin={props.origin}
          refreshTick={props.refreshTick}
          initialAccess={props.initialBotAccess}
        />
      </EnvironmentBlock>

      <EnvironmentBlock id="repository" title="environment.repository">
        <ReportingLanguageCard
          origin={props.origin}
          refreshTick={props.refreshTick}
          initialHosts={props.initialReportingHosts}
        />
      </EnvironmentBlock>

      <EnvironmentBlock id="reclaimable-space" title="environment.reclaimableSpace">
        <CommandLine command="rh worktrees list" />
      </EnvironmentBlock>
    </Scroll>
  );
}
