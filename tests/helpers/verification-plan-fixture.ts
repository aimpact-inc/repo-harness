import { validateVerificationPlan, type VerificationPlan } from '../../src/core/evidence/verification-plan';

/** Test-only fixture input for an explicit synthetic admission; never a runtime authority. */
export function verificationPlanFromFixtureText(text: string): VerificationPlan {
  const blocks = [...text.matchAll(/^## Verification Plan\s*\r?\n\s*```json\s*\r?\n([\s\S]*?)\r?\n```\s*$/gm)];
  if (blocks.length !== 1) throw new Error('Expected exactly one Verification Plan fixture block');
  let plan: unknown;
  try { plan = JSON.parse(blocks[0]![1]!); } catch { throw new Error('Verification Plan fixture has invalid JSON'); }
  return validateVerificationPlan(plan);
}
