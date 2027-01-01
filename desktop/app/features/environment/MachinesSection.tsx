import { effect, signal, Text, View, type Accessor } from "nsh";
import {
  decodeMachineLoadAnswer,
  decodeMachinesReport,
  machineLoadPath,
  OPERATOR_MACHINES_PATH,
  type LocalMachine,
  type MachineReading,
  type MachinesReport,
  type RemoteMachine,
} from "@rh/core/operator/machines";
import type { HerdrMachineState } from "@rh/core/terminal/herdr-machine-state";
import type { MachineLoad, ResourceUse } from "@rh/core/terminal/machine-load";
import { ageWords, localTimeWords } from "../../api/reads";
import { CommandLine } from "../../components/CommandLine";
import { SettingRow } from "../../components/SettingRow";
import { StatusMark, type StatusTone } from "../../components/StatusMark";
import { t, type OperatorMessageKey } from "../../i18n";
import { Badge, Button, Card, Icon, Progress, Separator, Spinner } from "../../ui";
import { createReportController, fetchSettings, type ReportController } from "../settings/settings-api";

/** A new reading of a machine, or `failed` when it gave none. A machine that is not in the map is still being read. */
export type NewLoads = ReadonlyMap<string, MachineReading | "failed">;

export interface MachinesController extends ReportController<MachinesReport> {
  readonly loads: Accessor<NewLoads>;
}

const connectedNames = (report: MachinesReport): readonly string[] =>
  report.herdr.state === "ready"
    ? report.herdr.machines.filter((row) => row.state === "connected").map((row) => row.name)
    : [];

/** After each report, every connected machine is read on its own, so a slow one does not hold the others. */
export function createMachinesController(
  origin: Accessor<string | null>,
  triggerKey: Accessor<string | null>,
  initialReport?: MachinesReport,
): MachinesController {
  const report = createReportController(OPERATOR_MACHINES_PATH, decodeMachinesReport, origin, triggerKey, initialReport);
  const loads = signal<NewLoads>(new Map());
  effect(() => {
    const view = report.view();
    const o = origin();
    if (o === null || triggerKey() === null || report.reading() || view.kind !== "ready") return;
    const ctrl = new AbortController();
    let read: NewLoads = new Map();
    loads.set(read);
    for (const name of connectedNames(view.report)) {
      void fetchSettings(o, machineLoadPath(name), decodeMachineLoadAnswer, ctrl.signal).then((answer) => {
        if (ctrl.signal.aborted) return;
        read = new Map([...read, [name, (answer.state === "ok" && answer.settings.reading) || "failed"]]);
        loads.set(read);
      });
    }
    return () => ctrl.abort();
  });
  return { ...report, loads };
}

/** This machine and the connected ones. */
export const onlineCount = (report: MachinesReport): number =>
  1 + connectedNames(report).length;

/** A machine at or above this share has little room for one more agent. */
const NEARLY_FULL_PERCENT = 90;

const STATE: Readonly<Record<Exclude<HerdrMachineState, "connected">, { readonly tone: StatusTone; readonly words: OperatorMessageKey }>> = {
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

const seatWords = (seats: number | null) =>
  seats === null ? null : seats === 0 ? t("machines.seatsNone") : t("machines.seats", { count: seats });

/** CPU, memory and disk: the bar shows what is used, the words say what is left. `missing` stands for a value that is not there. */
function LoadBars(props: { readonly load: MachineLoad | null; readonly missing: string }) {
  const bar = (id: "cpu" | "memory" | "disk", percent: number | null, words: () => string) => (
    <View testID={`machine-load-${id}`} class="flex-1 min-w-28">
      <Progress
        size="sm"
        value={percent ?? 0}
        label={t(`machines.${id}`)}
        valueText={percent === null ? props.missing : words()}
        tone={percent !== null && percent >= NEARLY_FULL_PERCENT ? "warning" : "default"}
      />
    </View>
  );
  const space = (id: "memory" | "disk", step: 1000 | 1024) => {
    const use = props.load?.[id] ?? null;
    return bar(id, use && sharePercent(use), () =>
      use === null ? "" : t("machines.left", { left: sizeWords(use.total_bytes - use.used_bytes, step) }));
  };
  const cpu = () => props.load?.cpu_percent ?? null;
  return (
    <View class="flex-row flex-wrap gap-x-6 gap-y-3">
      {bar("cpu", cpu(), () => `${cpu()}%`)}
      {space("memory", 1024)}
      {space("disk", 1000)}
    </View>
  );
}

/** What the machine has: cores and memory. */
const sizeOf = (load: MachineLoad | null): readonly (string | null)[] => [
  load?.cores ? t("machines.cores", { count: load.cores }) : null,
  load?.memory ? t("machines.memorySize", { size: sizeWords(load.memory.total_bytes, 1024) }) : null,
];

const line = (parts: readonly (string | null)[]) => parts.filter(Boolean).join(" · ");

function LocalRow(props: { readonly machine: LocalMachine }) {
  return (
    <View testID="machine-local" class="gap-3 px-4 py-4">
      <SettingRow
        title={props.machine.host}
        mark={<Badge variant="secondary">{t("machines.here")}</Badge>}
        hint={line([props.machine.cpu, ...sizeOf(props.machine), seatWords(props.machine.seats)])}
      />
      <LoadBars load={props.machine} missing={t("machines.unread")} />
    </View>
  );
}

function RemoteRow(props: { readonly machine: RemoteMachine; readonly fresh: MachineReading | "failed" | undefined }) {
  const connected = () => props.machine.state === "connected";
  const trouble = () => (props.machine.state === "connected" ? null : STATE[props.machine.state]);
  const since = () => (props.machine.since === null ? null : ageWords(props.machine.since, Date.now()));
  const shown = () => (typeof props.fresh === "object" ? props.fresh : props.machine.load);
  const readAt = () => {
    const load = shown();
    return load === null || load === props.fresh ? null : t("machines.readAt", { time: localTimeWords(load.read_at, Date.now()) });
  };
  return (
    <View testID={`machine-${props.machine.name}`} class="gap-3 px-4 py-4">
      <SettingRow
        title={props.machine.name}
        hint={line([
          props.machine.host === props.machine.name ? null : props.machine.host,
          ...(connected() ? [...sizeOf(shown()), seatWords(props.machine.seats), readAt()] : []),
        ])}
      >
        <If when={trouble()}>
          {(state) => (
            <View class="flex-row items-center gap-2">
              <StatusMark tone={state().tone} />
              <Text class="text-sm text-foreground">{t(state().words)}</Text>
              <If when={since()}>{(age) => <Text class="text-xs text-muted-foreground">{age()}</Text>}</If>
            </View>
          )}
        </If>
      </SettingRow>
      <If when={connected()}>
        <LoadBars load={shown()} missing={t(props.fresh === undefined && shown() === null ? "machines.readingOne" : "machines.unread")} />
      </If>
      <If when={props.machine.state === "needs_login"}>
        <CommandLine command={`hc machine login ${props.machine.name}`} />
      </If>
    </View>
  );
}

/** The machines that the owner can work on, each with its load: this one, then the ones that Herdr has added. */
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
                    <RemoteRow machine={machine()} fresh={props.machines.loads().get(machine().name)} />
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
