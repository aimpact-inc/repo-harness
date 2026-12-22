import { getJson } from "../../api/client";
import { decodeSetupSnapshot } from "@rh/core/setup/decode";
import {
  SETUP_HOSTS,
  type SetupCheck,
  type SetupHost,
  type SetupHostFacts,
  type SetupSkill,
  type SetupSkillHostRow,
  type SetupSnapshotV2,
} from "@rh/core/setup/types";

export const SETUP_CHECK_COMMAND = "rh setup check";

export async function fetchSetupSnapshot(
  origin: string,
  signalAbort?: AbortSignal,
): Promise<SetupSnapshotV2> {
  const answer = await getJson<SetupSnapshotV2>(
    origin,
    "/api/v1/setup",
    decodeSetupSnapshot,
    signalAbort,
  );
  if (!answer.ok) {
    throw new Error(answer.code || "setup_unavailable");
  }
  return answer.data;
}

const CHECK_RANK: Readonly<Record<SetupCheck["status"], number>> = {
  fail: 0,
  needs_agent: 1,
  warn: 2,
};

export function orderChecks(checks: readonly SetupCheck[]): readonly SetupCheck[] {
  return checks
    .map((check, index) => ({ check, index }))
    .sort(
      (left, right) =>
        CHECK_RANK[left.check.status] - CHECK_RANK[right.check.status] ||
        left.index - right.index,
    )
    .map((entry) => entry.check);
}

export function skillAbnormal(skill: SetupSkill): boolean {
  return Object.values(skill.hosts).some((row) => row !== null && !row.ok);
}

export function orderSkills(skills: readonly SetupSkill[]): readonly SetupSkill[] {
  return skills
    .filter(skillAbnormal)
    .concat(skills.filter((skill) => !skillAbnormal(skill)));
}

export type SkillCell =
  | "not_supported"
  | "not_installed"
  | "not_judged"
  | "drift"
  | SetupSkillHostRow["state"];

/** The hosts that the setup check judged a skill on. A host that repo-harness does not manage has no judgment. */
export function judgedSkillHosts(skills: readonly SetupSkill[]): readonly SetupHost[] {
  return SETUP_HOSTS.filter((host) => skills.some((skill) => skill.hosts[host] !== null));
}

/** The hosts that report an installed or missing state for a subagent role. */
export function fleetHosts(fleet: SetupSnapshotV2["fleet"]): readonly SetupHost[] {
  return SETUP_HOSTS.filter((host) => fleet.some((role) => role.hosts[host] !== null));
}

export function skillCell(skill: SetupSkill, host: SetupHost): SkillCell {
  const row = skill.hosts[host];
  if (row === null) {
    if (skill.catalog_hosts === null) return "not_judged";
    return skill.catalog_hosts.includes(host) ? "not_installed" : "not_supported";
  }
  if (!row.ok && row.state.startsWith("ok ")) return "drift";
  return row.state;
}

export type HostSentence =
  | {
      readonly kind: "package";
      readonly status: NonNullable<Extract<SetupHostFacts, { host: "pi" }>["package_check"]>;
    }
  | { readonly kind: "not_reported" }
  | { readonly kind: "not_detected" }
  | { readonly kind: "not_inspected" }
  | { readonly kind: "not_configured"; readonly managed: number; readonly expected: number }
  | {
      readonly kind: "connected";
      readonly managed: number;
      readonly expected: number;
      readonly projection: "consistent" | "drift" | null;
      readonly mismatches: number;
    };

export function hostSentence(host: SetupHostFacts): HostSentence {
  if (!host.reported) return { kind: "not_reported" };
  if (host.detected === false) return { kind: "not_detected" };
  if (host.host === "pi" && host.package_check !== null) {
    return { kind: "package", status: host.package_check };
  }
  const adapter = host.adapter;
  if (adapter === null) return { kind: "not_inspected" };
  if (!adapter.configured) {
    return {
      kind: "not_configured",
      managed: adapter.managed_entries,
      expected: adapter.expected_entries,
    };
  }
  return {
    kind: "connected",
    managed: adapter.managed_entries,
    expected: adapter.expected_entries,
    projection: adapter.projection,
    mismatches: adapter.mismatches.length,
  };
}
