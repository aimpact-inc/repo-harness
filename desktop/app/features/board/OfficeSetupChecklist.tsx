import { Text, View } from "nsh";
import type { BoardPlanV1 } from "@rh/core/board/board-contract";
import type { BoardSeatsV1 } from "@rh/core/board/board-snapshot/parents";
import {
  isTruncatedDevActivityReason,
  type DevActivitySnapshotV2,
  type DevActivitySourceHealth,
} from "@rh/core/dev-activity/types";
import type { BotAccessSnapshotV1 } from "@rh/core/operator/bot-access";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import { t, type OperatorMessageKey } from "../../i18n";
import { CommandLine } from "../../components/CommandLine";
import { Card, CardDescription, CardHeader, CardTitle, Separator, StatusIcon, type StatusTone } from "../../ui";
import { hcRepairCommands, HC_RESTART_COMMAND } from "../../api/hc-repair";
import type { OfficeCard, OfficeRepositoryView } from "./office-model";
import { ORCHESTRATOR_ARGV } from "./SeatsPage";
import type { BoardParentsRead, BoardSeatsRead } from "./board-api";

export type OfficeSetupRowId = "hc" | "gh" | "repository" | "seats" | "plan";
export type OfficeSetupState =
  | "ok"
  | "partial"
  | "missing"
  | "failed"
  | "unknown"
  | "optional";

export interface OfficeSetupRow {
  readonly id: OfficeSetupRowId;
  readonly state: OfficeSetupState;
  readonly detail: string;
  readonly commands: readonly string[];
}

export interface OfficeSetupReads {
  readonly repositories: readonly OperatorRepositoryV1[];
  readonly repositoriesError: string | null;
  readonly devActivity: DevActivitySnapshotV2 | null;
  readonly devActivityError: string | null;
  readonly botAccess: BotAccessSnapshotV1 | null;
  readonly botAccessReason: string | null;
}

const HC_STATUS_COMMAND = "hc server status";
const GH_STATUS_COMMAND = "gh auth status";
const REGISTER_COMMAND = "rh init";
const OPERATOR_COMMAND = "rh operator serve";
const ADD_REMOTE_COMMAND = "git remote add origin <url>";
const GITHUB_ID_COMMAND = "gh api repos/{owner}/{repo} --jq .id";
/** `rh update` installs hc when it is missing and updates it to the pinned floor. */
export const SKILL_UPDATE_COMMAND = "rh update";
const SEAT_ARGV_COMMAND = ORCHESTRATOR_ARGV
  .replace("orchestrator", "<seat>")
  .replace("<repository-id>", "<id>");
export const SEAT_LABEL_COMMAND =
  "hc label <t> repo-harness.repository=<id> repo-harness.seat=<seat>";

const STATE_TONE: Readonly<Record<OfficeSetupState, StatusTone>> = {
  ok: "success",
  partial: "warning",
  missing: "warning",
  failed: "destructive",
  unknown: "unknown",
  optional: "muted",
};

const githubSource = (repository: { readonly sources: readonly DevActivitySourceHealth[] }) =>
  repository.sources.find((s) => s.kind === "github");

function invalidSeat(list: BoardSeatsV1) {
  return list.seats.find((s) => s.seat_status === "unavailable" && s.state === "live");
}

export interface OverviewOfficeRoomEntry {
  readonly view: OfficeRepositoryView;
  readonly card: OfficeCard | null;
}

export function officeToolingFails(rows: readonly OfficeSetupRow[]): boolean {
  return rows.some(
    (r) =>
      (r.id === "hc" || r.id === "gh") &&
      (r.state === "missing" || r.state === "failed" || r.state === "partial"),
  );
}

export function officeSetupRows(
  reads: OfficeSetupReads,
  roomScope: {
    readonly repositoryId: string;
    readonly parent: number | null;
    readonly parents: BoardParentsRead | null;
    readonly seats: BoardSeatsRead | null;
    readonly plan: BoardPlanV1 | "no_parent" | "unread";
  } | null,
  overviewRooms?: readonly OverviewOfficeRoomEntry[],
): readonly OfficeSetupRow[] {
  const row = (
    id: OfficeSetupRowId,
    state: OfficeSetupState,
    detail: string,
    commands: readonly string[],
  ): OfficeSetupRow => ({ id, state, detail, commands });

  // 1. hc
  let hc: OfficeSetupRow;
  if (!reads.botAccess && !reads.botAccessReason) {
    hc = row("hc", "unknown", t("board.office.setup.pending"), [HC_STATUS_COMMAND]);
  } else if (!reads.botAccess) {
    hc = row(
      "hc",
      "unknown",
      reads.botAccessReason === "bot_access_pending"
        ? t("board.office.setup.pending")
        : t(`bots.reason.${reads.botAccessReason!}` as OperatorMessageKey),
      [HC_STATUS_COMMAND],
    );
  } else if (reads.botAccess.hc.state === "unavailable") {
    const reason = reads.botAccess.hc.reason;
    const detail = t(`bots.hc.reason.${reason}`);
    hc =
      reason === "hc_missing"
        ? row("hc", "missing", detail, [SKILL_UPDATE_COMMAND])
        : row("hc", "failed", detail, [HC_RESTART_COMMAND]);
  } else {
    const { state, expected, actual } = reads.botAccess.hc.version.value;
    const words = { version: actual.version, min: expected.min_version };
    if (state === "mismatch") {
      hc = row(
        "hc",
        "failed",
        `${t("bots.hc.mismatch", words)} ${t("bots.hc.reason.hc_version_mismatch", words)}`,
        hcRepairCommands(expected.min_version),
      );
    } else if (reads.botAccess.hc.terminals.state !== "ok") {
      hc = row("hc", "failed", t("bots.hc.reason.hc_terminals_failed"), [HC_STATUS_COMMAND]);
    } else {
      hc = row("hc", "ok", t("bots.hc.aligned", words), [HC_STATUS_COMMAND]);
    }
  }

  // 2. gh
  const reposInActivity = reads.devActivity
    ? reads.devActivity.repositories.filter(
        (r) => roomScope === null || r.repository_id === roomScope.repositoryId,
      )
    : [];
  const sources = reposInActivity.flatMap((r) => githubSource(r) ?? []);
  let gh: OfficeSetupRow;
  if (!reads.devActivity && reads.devActivityError) {
    gh = row("gh", "unknown", t("board.reason.unreachable"), [GH_STATUS_COMMAND]);
  } else if (sources.length === 0) {
    gh = row("gh", "unknown", t("board.office.setup.gh.unread"), [GH_STATUS_COMMAND]);
  } else if (
    sources.some((s) => s.status === "ok" || isTruncatedDevActivityReason(s.reason))
  ) {
    gh = row("gh", "ok", t("board.office.setup.gh.ok"), [GH_STATUS_COMMAND]);
  } else if (sources.some((s) => s.reason === "gh_not_installed")) {
    gh = row("gh", "missing", t("board.office.setup.gh.missing"), [GH_STATUS_COMMAND]);
  } else {
    const fail = sources.find((s) => s.reason?.startsWith("gh_"));
    if (fail) {
      gh = row("gh", "failed", t("board.office.setup.gh.failed", { reason: fail.reason! }), [
        GH_STATUS_COMMAND,
      ]);
    } else if (sources.every((s) => s.status === "not_configured")) {
      gh = row("gh", "unknown", t("board.office.setup.gh.noRemote"), [GH_STATUS_COMMAND]);
    } else {
      const unresolved = sources.find(
        (s) => s.status !== "not_configured" && s.reason !== null,
      );
      gh = row(
        "gh",
        "unknown",
        unresolved === undefined
          ? t("board.office.setup.gh.unread")
          : t("board.office.setup.gh.unresolved", { reason: unresolved.reason! }),
        [GH_STATUS_COMMAND],
      );
    }
  }

  // 3. repository
  let repoRow: OfficeSetupRow;
  if (reads.repositoriesError && reads.repositories.length === 0) {
    repoRow = row("repository", "unknown", t("repositories.failed.body"), [OPERATOR_COMMAND]);
  } else if (reads.repositories.length === 0) {
    repoRow = row("repository", "missing", t("board.office.setup.repository.none"), [
      REGISTER_COMMAND,
    ]);
  } else {
    repoRow = row("repository", "ok", t("board.office.setup.repository.github"), [
      GITHUB_ID_COMMAND,
    ]);
  }

  // 4. seats
  let seatsRow: OfficeSetupRow;
  if (!roomScope && overviewRooms) {
    if (overviewRooms.length === 0) {
      seatsRow = row("seats", "unknown", t("board.office.setup.seats.noRepository"), [
        SEAT_ARGV_COMMAND,
        SEAT_LABEL_COMMAND,
      ]);
    } else {
      const lit = overviewRooms.filter((r) => r.card?.lit === true).length;
      const reasons = overviewRooms.flatMap((r) =>
        r.view.kind === "failed" ? [r.view.reason] : [],
      );
      const unread = overviewRooms.filter((r) => r.card === null).length;
      if (lit > 0) {
        seatsRow = row(
          "seats",
          "ok",
          unread === 0
            ? t("board.office.setup.seats.rooms", { count: lit, total: overviewRooms.length })
            : t("board.office.setup.seats.roomsPartial", {
                count: lit,
                unknown: unread,
                reason: reasons[0] ?? t("board.office.setup.notRead"),
              }),
          [SEAT_ARGV_COMMAND, SEAT_LABEL_COMMAND],
        );
      } else {
        const labelled = overviewRooms.flatMap((r) =>
          r.view.kind === "ready" && invalidSeat(r.view.seats) !== undefined
            ? [r.view.seats]
            : [],
        );
        if (labelled[0] !== undefined) {
          seatsRow = row(
            "seats",
            "failed",
            t("board.office.setup.seats.invalid", {
              address: invalidSeat(labelled[0])!.address,
            }),
            [SEAT_ARGV_COMMAND, SEAT_LABEL_COMMAND],
          );
        } else if (reasons[0] !== undefined) {
          seatsRow = row(
            "seats",
            reasons[0] === "parents_hc_failed" ? "failed" : "unknown",
            t(`board.reason.${reasons[0]}` as OperatorMessageKey),
            [SEAT_ARGV_COMMAND, SEAT_LABEL_COMMAND],
          );
        } else {
          seatsRow = row(
            "seats",
            unread > 0 ? "unknown" : "missing",
            unread > 0 ? t("board.office.setup.pending") : t("board.office.setup.seats.none"),
            [SEAT_ARGV_COMMAND, SEAT_LABEL_COMMAND],
          );
        }
      }
    }
  } else if (!roomScope) {
    seatsRow = row(
      "seats",
      reads.repositories.length === 0 ? "unknown" : "missing",
      reads.repositories.length === 0
        ? t("board.office.setup.seats.noRepository")
        : t("board.office.setup.seats.none"),
      [SEAT_ARGV_COMMAND, SEAT_LABEL_COMMAND],
    );
  } else if (!roomScope.seats || roomScope.seats.state === "pending") {
    seatsRow = row("seats", "unknown", t("board.office.setup.pending"), [
      SEAT_ARGV_COMMAND,
      SEAT_LABEL_COMMAND,
    ]);
  } else if (roomScope.seats.state === "unavailable") {
    const rsn = roomScope.seats.reason;
    seatsRow = row(
      "seats",
      rsn === "parents_hc_failed" ? "failed" : "unknown",
      t(`board.reason.${rsn}` as OperatorMessageKey),
      [SEAT_ARGV_COMMAND, SEAT_LABEL_COMMAND],
    );
  } else {
    const inv = invalidSeat(roomScope.seats.seats);
    seatsRow =
      inv === undefined
        ? row("seats", "missing", t("board.office.setup.seats.none"), [
            SEAT_ARGV_COMMAND,
            SEAT_LABEL_COMMAND,
          ])
        : row("seats", "failed", t("board.office.setup.seats.invalid", { address: inv.address }), [
            SEAT_ARGV_COMMAND,
            SEAT_LABEL_COMMAND,
          ]);
  }

  // 5. plan
  const num = roomScope && roomScope.parent !== null ? String(roomScope.parent) : "<n>";
  const writeCmd = `gh issue comment ${num} --body-file <plan-file>`;
  const readCmd = `rh board --parent ${num}`;
  let planRow: OfficeSetupRow;
  if (!roomScope && overviewRooms) {
    if (overviewRooms.length === 0) {
      planRow = row("plan", "unknown", t("board.office.setup.plan.noRepository"), [readCmd]);
    } else {
      const plans = overviewRooms.map(({ view, card }) => {
        if (card === null) return { reason: view.kind === "failed" ? view.reason : null };
        const { board, room } = card;
        if (board.status === "no_parent") return "no_parent" as const;
        if (board.status === "loading") return { reason: null };
        if (board.status === "not_read") return { reason: "not_read" };
        if (board.status === "unavailable") return { reason: board.reason };
        return room.plan.status === "none" ? { reason: "plan_not_observed" } : ("planned" as const);
      });
      const planned = plans.filter((p) => p === "planned").length;
      const unknown = plans.flatMap((p) => (typeof p === "object" ? [p] : []));
      if (unknown[0] !== undefined) {
        planRow = row(
          "plan",
          "unknown",
          t("board.office.setup.plan.unknownCount", {
            count: planned,
            unknown: unknown.length,
            reason: unknown[0].reason ?? t("board.office.setup.notRead"),
          }),
          [readCmd],
        );
      } else {
        planRow =
          planned > 0
            ? row("plan", "ok", t("board.office.setup.plan.count", { count: planned }), [readCmd])
            : row("plan", "optional", t("board.office.setup.plan.none"), [writeCmd]);
      }
    }
  } else if (!roomScope || roomScope.plan === "no_parent") {
    planRow = row("plan", "optional", t("board.office.setup.plan.none"), [writeCmd]);
  } else if (roomScope.plan === "unread") {
    planRow = row(
      "plan",
      "unknown",
      t("board.office.setup.plan.unread", {
        reason:
          roomScope.parents?.state === "unavailable"
            ? roomScope.parents.reason
            : t("board.office.setup.notRead"),
      }),
      [readCmd],
    );
  } else if (roomScope.plan.status === "observed") {
    planRow = row("plan", "ok", t("board.office.setup.plan.observed", { parent: num }), [
      readCmd,
    ]);
  } else if (roomScope.plan.status === "unavailable") {
    planRow = row(
      "plan",
      "unknown",
      t("board.office.setup.plan.unavailable", { reason: roomScope.plan.reason }),
      [readCmd],
    );
  } else {
    planRow = row(
      "plan",
      "optional",
      roomScope.plan.truncated
        ? t("board.office.setup.plan.truncated")
        : t("board.office.setup.plan.absent", { parent: num }),
      [readCmd],
    );
  }

  return [hc, gh, repoRow, seatsRow, planRow];
}

export function OfficeSetupChecklist(props: { readonly rows: readonly OfficeSetupRow[] }) {
  return (
    <Card testID="office-setup-checklist" size="sm">
      <CardHeader>
        <CardTitle>{t("board.office.setup.title")}</CardTitle>
        <CardDescription>{t("board.office.setup.body")}</CardDescription>
      </CardHeader>
      <View>
        <Each of={props.rows} key={(r) => r.id}>
          {(row) => (
            <View class="gap-2.5">
              <Separator />
              <View class="flex-row flex-wrap items-center justify-between gap-2 pt-1.5">
                <Text class="text-sm font-medium text-foreground">
                  {t(`board.office.setup.row.${row().id}`)}
                </Text>
                <View class="flex-row items-center gap-1.5">
                  <StatusIcon tone={STATE_TONE[row().state]} />
                  <Text class="text-xs text-muted-foreground">
                    {t(`board.office.setup.state.${row().state}`)}
                  </Text>
                </View>
              </View>
              <Text class="text-sm text-foreground">{row().detail}</Text>
              <View class="gap-1.5 pb-4">
                <Each of={row().commands} key={(c) => c}>
                  {(cmd) => <CommandLine command={cmd()} />}
                </Each>
              </View>
            </View>
          )}
        </Each>
      </View>
    </Card>
  );
}
