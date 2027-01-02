import { computed, effect, Scroll, signal, Text, untracked, View, type Accessor } from "nsh";
import planMap from "@rh/assets/plan-map.json";
import { validLocalProjectName } from "@rh/core/operator/project-create";
import { PM_DEFAULT_BRAIN_PATH, decodePmDefaultBrainDiscovery, type PmDefaultBrainDiscovery } from "@rh/core/operator/pm-default-brain";
import type { PmBrainChoice } from "@rh/core/operator/pm-configuration";
import { OperatorHost } from "repo-harness-native";
import { PmBrainPicker, standingBrain } from "../features/direction/PmBrainPicker";
import { createPmTeam, PmTeam, teamPeople } from "../features/direction/PmTeam";
import { agentArt, agentName } from "../features/direction/PmWelcome";
import { PixelArt } from "../features/board/PixelArt";
import { seatHostId, type SeatRuntime } from "@rh/core/board/seats-settings";
import { applyProjectPm, keepAsFirstChoice, readProjectPm } from "../features/direction/pm-configure";
import { seatChoices } from "../features/direction/pm-team";
import { t } from "../i18n";
import {
  Alert,
  AlertTitle,
  Button,
  Card,
  Dialog,
  DialogHeader,
  DialogTitle,
  Field,
  FieldError,
  FieldLabel,
  Input,
  RadioGroup,
  RadioGroupItem,
} from "../ui";
import { CommandLine } from "../components/CommandLine";

export interface StackPlan {
  readonly code: string;
  readonly name: string;
  readonly stack: string;
  /** `stack`: the command runs the official create command. `structure`: it writes the harness structure only. */
  readonly scaffold: string;
}

/** The stack plans in catalog order. `assets/plan-map.json` is their one source; the app keeps no copy. */
export const STACK_PLANS: readonly StackPlan[] = Object.entries(planMap.plans).map(([code, plan]) => ({
  code,
  name: plan.name,
  stack: plan.stack,
  scaffold: plan.scaffold,
}));

const PROJECT_NAME = /^[a-z0-9][a-z0-9._-]*$/u;
export const DEFAULT_PLAN = "C";

/** True when `rh run init-project` writes only the harness structure for the plan and does not install its stack. */
export const structureOnly = (plan: string): boolean =>
  STACK_PLANS.find((entry) => entry.code === plan)?.scaffold === "structure";

export const validProjectName = (name: string): boolean => PROJECT_NAME.test(name);

/** The `rh run init-project` command for a name and a plan code, or null when either is not valid. */
export function initProjectCommand(name: string, plan: string): string | null {
  if (!validProjectName(name) || !STACK_PLANS.some((entry) => entry.code === plan)) return null;
  return `rh run init-project ${name} ${plan}`;
}

type Host = Accessor<{ readonly origin: string } | null>;

/** The PM and the team of a new project. Both stand filled in, so a project needs no answer. */
function createSetup(host: Host) {
  const found = signal<PmDefaultBrainDiscovery | null>(null);
  const picked = signal<PmBrainChoice | null>(null);
  const failed = signal(false);
  const team = createPmTeam(() => host()?.origin ?? "", () => seatChoices(found()));
  effect(() => {
    const own = host();
    let current = own !== null;
    if (!own) return;
    untracked(() => { found.set(null); failed.set(false); });
    void OperatorHost.postWrite(`${PM_DEFAULT_BRAIN_PATH}/read`, JSON.stringify({ discover_brains: true })).then((reply) => {
      if (!current) return;
      if (reply.status !== 200) throw new Error("pm_default_brain_unavailable");
      found.set(decodePmDefaultBrainDiscovery(JSON.parse(reply.body)));
    }).catch(() => { if (current) failed.set(true); });
    return () => { current = false; };
  });
  const brain = () => standingBrain(found()?.choices ?? [], picked(), found()?.brain ?? null);
  /** False when a choice is not stored for sure. Another call reads first and then finishes what is missing. */
  const store = async (repositoryId: string): Promise<boolean> => {
    const chosen = brain();
    if (chosen !== null) {
      const own = await readProjectPm(repositoryId, true);
      if (own.state !== "ok") return false;
      if (own.value.pm === null) {
        const answer = await applyProjectPm(repositoryId, { id: OperatorHost.randomUuid(), revision: own.value.config_revision, brain: chosen, localOnly: true });
        if (answer.state !== "ok") return false;
        if (found()?.brain === null) void keepAsFirstChoice(chosen);
      }
    }
    if (team.blocked() || await team.save()) return true;
    team.retry();
    return false;
  };
  return { found, failed, picked, brain, team, store };
}

interface NewProjectProps {
  readonly host: Host;
  /** Creates the project in a folder that the owner picks. Null: nothing was created, and the flow says why. */
  readonly create: (name: string) => Promise<string | null>;
  /** False on the first use, where the PM and the team were chosen a moment ago. */
  readonly setup?: boolean;
  readonly onCreated: (repositoryId: string) => void;
}

function Person(props: { readonly duty: string; readonly runtime: SeatRuntime }) {
  const id = () => seatHostId(props.runtime);
  return (
    <View class="flex-row items-center gap-2">
      <If when={agentArt(id())}>{(name) => <PixelArt name={name()} />}</If>
      <View>
        <Text class="text-xs text-muted-foreground">{props.duty}</Text>
        <Text class="text-sm font-medium text-strong">{agentName(id())}</Text>
      </View>
    </View>
  );
}

function NewProjectForm(props: NewProjectProps) {
  const name = signal("my-app");
  const plan = signal(DEFAULT_PLAN);
  const command = computed(() => initProjectCommand(name(), plan()));
  const valid = () => validLocalProjectName(name());
  const changing = signal(false), stack = signal(false);
  const busy = signal(false), unsaved = signal(false);
  const created = signal<string | null>(null);
  const setup = props.setup === false ? null : createSetup(props.host);
  const create = async () => {
    if (!valid() || busy()) return;
    busy.set(true);
    unsaved.set(false);
    try {
      const id = created() ?? await props.create(name());
      if (id === null) return;
      created.set(id);
      if (setup === null || await setup.store(id)) props.onCreated(id);
      else unsaved.set(true);
    } finally { busy.set(false); }
  };
  return (
    <View class="gap-4">
      <Scroll class={stack() ? "max-h-72" : "max-h-96"} contentClass="w-full gap-5">
        <Field invalid={!valid()}>
          <FieldLabel>{t("newProject.name")}</FieldLabel>
          <Input
            testID="new-project-name"
            autoCorrect={false}
            value={name()}
            invalid={!valid()}
            disabled={created() !== null}
            accessibilityLabel={t("newProject.name")}
            onChange={(e) => name.set(e.value)}
          />
          <FieldError testID="new-project-name-error">{valid() ? null : t("newProject.nameInvalid")}</FieldError>
        </Field>
        <If when={stack() ? null : setup}>
          {(own) => <>
            <View testID="new-project-pm" class="gap-2">
              <Text class="text-sm font-medium text-foreground">PM</Text>
              <If when={!own().failed() && own().found()?.choices.length !== 0} else={
                <Text class="text-sm text-muted-foreground">{t(own().failed() ? "pm.onboard.unread" : "pm.onboard.nobodyTitle")}</Text>
              }>
                <PmBrainPicker compact start choices={own().found()?.choices ?? null} value={own().brain()} disabled={busy()} onChange={own().picked.set} />
              </If>
            </View>
            <If when={own().team.routes().length > 0}>
              <View testID="new-project-team" class="gap-2">
                <View class="flex-row items-baseline gap-2">
                  <Text class="text-sm font-medium text-foreground">{t("pm.onboard.teamTitle")}</Text>
                  <Text class="text-xs text-muted-foreground">{t("newProject.teamShared")}</Text>
                </View>
                <If when={changing() ? null : teamPeople(own().team)} else={<PmTeam team={own().team} />}>
                  {(people) => (
                    <Card size="sm" class="flex-row flex-wrap items-center gap-5">
                      <Person duty={t("pm.onboard.writers")} runtime={people().writer} />
                      <Person duty={t("newProject.checks")} runtime={people().checker} />
                      <View class="flex-1" />
                      <Button testID="new-project-team-change" size="sm" variant="ghost" disabled={busy()} onPress={() => changing.set(true)}>{t("newProject.teamChange")}</Button>
                    </Card>
                  )}
                </If>
              </View>
            </If>
          </>}
        </If>
        <If when={stack()}>
          <View class="gap-3">
            <RadioGroup testID="new-project-plans" accessibilityLabel={t("newProject.plan")} value={plan()} onValueChange={(next) => plan.set(next)}>
              <Each of={STACK_PLANS} key={(entry) => entry.code}>
                {(entry) => <RadioGroupItem testID={`new-project-plan-${entry().code}`} value={entry().code} label={entry().name} description={entry().stack} />}
              </Each>
            </RadioGroup>
          </View>
        </If>
      </Scroll>
      <If when={stack()}>
        <If when={structureOnly(plan())}>
          <Alert testID="new-project-structure-only" variant="warning"><AlertTitle>{t("newProject.structureOnly")}</AlertTitle></Alert>
        </If>
        <If when={command()}>
          {(cmd) => <View class="gap-2"><Text class="text-sm text-muted-foreground">{t("newProject.body")}</Text><CommandLine command={cmd()} /></View>}
        </If>
      </If>
      <If when={unsaved()}><Text testID="new-project-unsaved" role="alert" class="text-sm text-warning-text">{t("newProject.unsaved")}</Text></If>
      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <Button testID="new-project-stack" size="sm" variant="ghost" disabled={busy() || created() !== null} onPress={() => stack.update((on) => !on)}>
          {t(stack() ? "newProject.noStack" : "newProject.stack")}
        </Button>
        <If when={!stack()}>
          <Button testID="new-project-create-local" disabled={!valid() || busy()} loading={busy()} onPress={() => void create()}>
            {t(unsaved() ? "pm.onboard.retry" : "newProject.createLocal")}
          </Button>
        </If>
      </View>
    </View>
  );
}

/** A name, the PM and the team in one place, and one press. The PM belongs to this project; the team is the one of this computer. */
export function NewProjectDialog(props: NewProjectProps & { readonly open: boolean; readonly onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog testID="new-project-dialog" open={props.open} onOpenChange={props.onOpenChange} class="max-w-2xl">
      <DialogHeader>
        <DialogTitle>{t("newProject.title")}</DialogTitle>
      </DialogHeader>
      <If when={props.open}>
        <NewProjectForm host={props.host} create={props.create} setup={props.setup}
          onCreated={(id) => { props.onOpenChange(false); props.onCreated(id); }} />
      </If>
    </Dialog>
  );
}
