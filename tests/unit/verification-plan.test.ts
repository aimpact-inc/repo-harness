import { describe, expect, test } from "bun:test";

import {
  fingerprintVerificationCheck,
  hashVerificationPlan,
  validateVerificationPlan,
  VerificationPlanValidationError,
} from "../../src/core/evidence/verification-plan";

const currentCheck = {
  id: "focused",
  kind: "package_test",
  path: "tests/focused.test.ts",
  cwd: ".",
  phase: "verification",
  cost: "normal",
  evidence_policy: "current_exact",
  necessity: "covers the changed execution decision",
  inputs: { env: [] },
} as const;

describe("Verification Plan schema", () => {
  test("accepts an explicit empty plan without treating a missing plan as equivalent", () => {
    expect(validateVerificationPlan({ protocol: 1, checks: [] })).toEqual({ protocol: 1, checks: [] });
    expect(() => validateVerificationPlan(undefined)).toThrow(VerificationPlanValidationError);
  });

  test("validates current exact and explicit baseline plus delta descriptors", () => {
    const plan = validateVerificationPlan({
      protocol: 1,
      checks: [
        currentCheck,
        {
          id: "historical-full",
          kind: "command",
          command: "bun test",
          cwd: ".",
          phase: "verification",
          cost: "expensive",
          evidence_policy: "baseline_with_delta",
          necessity: "retain the frozen full-suite fact and cover this delta",
          inputs: { env: ["CI"] },
          baseline: { run_file: ".ai/harness/runs/full.json", execution_id: "evt-full" },
          delta_checks: ["focused"],
        },
      ],
    });
    expect(plan.checks).toHaveLength(2);
    expect(hashVerificationPlan(plan)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(fingerprintVerificationCheck(plan.checks[0]!)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  test("rejects unknown fields, kind ambiguity, and baseline without explicit current delta", () => {
    expect(() => validateVerificationPlan({ protocol: 1, checks: [{ ...currentCheck, surprise: true }] }))
      .toThrow(VerificationPlanValidationError);
    expect(() => validateVerificationPlan({ protocol: 1, checks: [{ ...currentCheck, command: "true" }] }))
      .toThrow("command is forbidden");
    expect(() => validateVerificationPlan({
      protocol: 1,
      checks: [{
        ...currentCheck,
        id: "full",
        evidence_policy: "baseline_with_delta",
        baseline: { run_file: ".ai/harness/runs/full.json", execution_id: "evt-full" },
        delta_checks: [],
      }],
    })).toThrow("non-empty");
    expect(() => validateVerificationPlan({
      protocol: 1,
      checks: [{ ...currentCheck, kind: "command", path: undefined, command: "bun run benchmark:harness" }],
    })).toThrow("forbidden evidence producer");
    expect(() => validateVerificationPlan({
      protocol: 1,
      checks: [{ ...currentCheck, kind: "command", path: undefined, command: "repo-harness install" }],
    })).toThrow("forbidden evidence producer");
    expect(() => validateVerificationPlan({
      protocol: 1,
      checks: [{ ...currentCheck, kind: "command", path: undefined, command: "rh init" }],
    })).toThrow("forbidden evidence producer");
    expect(validateVerificationPlan({
      protocol: 1,
      checks: [{ ...currentCheck, kind: "command", path: undefined, command: "npm install --no-audit" }],
    }).checks).toHaveLength(1);
    expect(validateVerificationPlan({
      protocol: 1,
      checks: [{ ...currentCheck, kind: "command", path: undefined, command: "bun install --frozen-lockfile" }],
    }).checks).toHaveLength(1);
    expect(() => validateVerificationPlan({
      protocol: 1,
      checks: [
        { ...currentCheck, id: "later", phase: "verification" },
        {
          ...currentCheck,
          id: "preflight-baseline",
          phase: "preflight",
          evidence_policy: "baseline_with_delta",
          baseline: { run_file: ".ai/harness/runs/verification-vx-old.json", execution_id: "vx-old" },
          delta_checks: ["later"],
        },
      ],
    })).toThrow("may not depend on verification-phase delta check later");
  });

});
