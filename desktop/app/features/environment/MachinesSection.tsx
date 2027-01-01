import { Text, View, type Accessor } from "nsh";
import {
  decodeMachinesReport,
  OPERATOR_MACHINES_PATH,
  type LocalMachine,
  type MachinesReport,
  type RemoteMachine,
  type ResourceUse,
} from "@rh/core/operator/machines";
import type { HerdrMachineState } from "@rh/core/terminal/herdr-machine-state";
import { ageWords } from "../../api/reads";
import { CommandLine } from "../../components/CommandLine";
import { SettingRow } from "../../components/SettingRow";
import { StatusMark, type StatusTone } from "../../components/StatusMark";
import { t, type OperatorMessageKey } from "../../i18n";
import { Badge, Button, Card, Icon, Progress, Separator, Spinner } from "../../ui";
import { createReportController, type ReportController } from "../settings/settings-api";

export type MachinesController = ReportController<MachinesReport>;

export function createMachinesController(
  origin: Accessor<string | null>,
  triggerKey: Accessor<string | null>,
  initialReport?: MachinesReport,
): MachinesController {
  return createReportController(OPERATOR_MACHINES_PATH, decodeMachinesReport, origin, triggerKey, initialReport);
}

/** This machine and the connected ones. */
export const onlineCount = (report: MachinesReport): number =>
  1 + (report.herdr.state === "ready" ? report.herdr.machines.filter((row) => row.state === "connected").length : 0);

/** A machine at or above this share has little room for one more agent. */
const NEARLY_FULL_PERCENT = 90;

const STATE: Readonly<Record<HerdrMachineState, { readonly tone: StatusTone; readonly words: OperatorMessageKey }>> = {
  connected: { tone: "success", words: "machines.state.connected" },
  connecting: { tone: "muted", words: "machines.state.connecting" },
  needs_login: { tone: "warning", words: "machines.state.needsLogin" },
  unreachable: { tone: "warning", words: "machines.state.unreachable" },
};

/** Memory counts in 1024 steps and a disk in 1000 steps, as each system shows them. */
function sizeWords(bytes: number, step: 1000 | 1024): string {
  const gb = bytes / step ** 3;
  const [value, unit] = gb >= step ? [gb / step, "TB"] : [gb, "GB"];
  return `${value < 10 ? Math.round(value * 10) / 10 : Math.round(value)} ${unit}`;
}

const sharePercent = (use: ResourceUse) =>
  use.total_bytes === 0 ? 0 : Math.round((use.used_bytes / use.total_bytes) * 100);

/** One load: the bar shows what is used, the words say what is left. */
function Load(props: { readonly id: string; readonly label: string; readonly percent: number | null; readonly words: string }) {
  return (
    <View testID={`machine-load-${props.id}`} class="flex-1 min-w-40">
      <Progress
        size="sm"
        value={props.percent ?? 0}
        label={props.label}
        valueText={props.percent === null ? t("machines.unread") : props.words}
        tone={props.percent !== null && props.percent >= NEARLY_FULL_PERCENT ? "warning" : "default"}
      />
    </View>
  );
}

const seatWords = (seats: number | null) =>
  seats === null ? null : seats === 0 ? t("machines.seatsNone") : t("machines.seats", { count: seats });

function LocalRow(props: { readonly machine: LocalMachine }) {
  const left = (use: ResourceUse | null, step: 1000 | 1024) =>
    use === null
      ? ""
      : t("machines.left", { left: sizeWords(use.total_bytes - use.used_bytes, step), total: sizeWords(use.total_bytes, step) });
  return (
    <View testID="machine-local" class="gap-4 px-4 py-4">
      <SettingRow
        title={props.machine.host}
        mark={<Badge variant="secondary">{t("machines.here")}</Badge>}
        hint={[props.machine.cpu, t("machines.cores", { count: props.machine.cores }), seatWords(props.machine.seats)]
          .filter(Boolean)
          .join(" · ")}
      />
      <View class="flex-row flex-wrap gap-x-6 gap-y-3">
        <Load id="cpu" label={t("machines.cpu")} percent={props.machine.cpu_percent} words={`${props.machine.cpu_percent}%`} />
        <Load
          id="memory"
          label={t("machines.memory")}
          percent={props.machine.memory && sharePercent(props.machine.memory)}
          words={left(props.machine.memory, 1024)}
        />
        <Load
          id="disk"
          label={t("machines.disk")}
          percent={props.machine.disk && sharePercent(props.machine.disk)}
          words={left(props.machine.disk, 1000)}
        />
      </View>
    </View>
  );
}

function RemoteRow(props: { readonly machine: RemoteMachine }) {
  const state = () => STATE[props.machine.state];
  const since = () => (props.machine.since === null ? null : ageWords(props.machine.since, Date.now()));
  return (
    <View testID={`machine-${props.machine.name}`} class="gap-3 px-4 py-4">
      <SettingRow
        title={props.machine.name}
        hint={[props.machine.host, props.machine.state === "connected" ? seatWords(props.machine.seats) : null]
          .filter(Boolean)
          .join(" · ")}
      >
        <View class="flex-row items-center gap-2">
          <StatusMark tone={state().tone} />
          <Text class="text-sm text-foreground">{t(state().words)}</Text>
          <If when={since()}>{(age) => <Text class="text-xs text-muted-foreground">{age()}</Text>}</If>
        </View>
      </SettingRow>
      <If when={props.machine.state === "needs_login"}>
        <CommandLine command={`hc machine login ${props.machine.name}`} />
      </If>
    </View>
  );
}

/** The machines that the owner can work on: this one with its load, then the ones that Herdr has added. */
export function MachinesSection(props: { readonly machines: MachinesController }) {
  const report = () => {
    const view = props.machines.view();
    return view.kind === "ready" ? view.report : null;
  };
  const remote = () => {
    const herdr = report()?.herdr;
    return herdr?.state === "ready" ? herdr.machines : [];
  };
  return (
    <View testID="machines-section" class="gap-4">
      <If when={props.machines.view().kind === "loading"}>
        <Spinner label={t("machines.reading")} />
      </If>
      <If when={props.machines.view().kind === "unavailable"}>
        <Text testID="machines-unavailable" class="text-sm text-muted-foreground">{t("machines.unavailable")}</Text>
      </If>
      <If when={report()}>
        {(read) => (
          <>
            <Card class="gap-0 overflow-hidden p-0">
              <LocalRow machine={read().local} />
              <Each of={remote()} key={(machine) => machine.name}>
                {(machine) => (
                  <View>
                    <Separator />
                    <RemoteRow machine={machine()} />
                  </View>
                )}
              </Each>
            </Card>
            <Card testID="machines-add" size="sm" class="gap-3">
              <If
                when={read().herdr.state === "ready"}
                else={
                  <SettingRow
                    title={t("machines.add")}
                    hint={t(read().herdr.state === "missing" ? "machines.herdrMissing" : "machines.herdrUnreadable")}
                  />
                }
              >
                <SettingRow title={t("machines.add")} hint={t("machines.addHint")} />
                <CommandLine command="hc machine add user@host" />
              </If>
            </Card>
          </>
        )}
      </If>
      <View class="flex-row items-center justify-between gap-3">
        <Text class="flex-1 min-w-0 px-1 text-xs text-muted-foreground">{t("machines.dispatchLocal")}</Text>
        <Button
          testID="machines-refresh"
          size="sm"
          variant="ghost"
          loading={props.machines.reading()}
          onPress={props.machines.refresh}
        >
          <If when={!props.machines.reading()}>
            <Icon name="refresh-cw" />
          </If>
          {t("setup.quota.refresh")}
        </Button>
      </View>
    </View>
  );
}
