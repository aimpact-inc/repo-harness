/**
 * The rule registry: one entry per rule with its stable id, its parameters and
 * the repair hint that a failing check prints; a rule that only reports has no hint. The id has the same spelling in
 * `.ai/harness/policy.json` (`rules.<id>`) and in each result. The registry
 * holds no parameter value: the policy is the one authority for the caps.
 */
export interface RuleEntry<Parameter extends string> {
  readonly id: string;
  readonly parameters: Readonly<Record<Parameter, string>>;
  readonly repair: string | null;
}

export interface TestBudgetParameters {
  readonly ratio_cap: number;
  readonly file_cap: number;
  readonly test_paths: readonly string[];
  readonly product_paths: readonly string[];
}

export interface CodeBoundariesForbidImportRule {
  readonly from: string;
  readonly to: string;
  readonly fix?: string;
}

export interface CodeBoundariesParameters {
  readonly pure_roots: readonly string[];
  readonly forbid_imports: readonly CodeBoundariesForbidImportRule[];
  readonly no_intra_layer_cycles: readonly string[];
  readonly retired_paths: readonly string[];
}

export interface CommentHygieneParameters {
  readonly max_block_lines: number;
}

export const RULES = {
  TestBudget: {
    id: 'TestBudget',
    parameters: {
      ratio_cap: 'the largest number of added test lines for each added product line',
      file_cap: 'the largest number of added test files',
      test_paths: 'repository path prefixes of test files; a test path wins over a product path',
      product_paths: 'repository path prefixes of product files',
    },
    // Telemetry (#3181): the check reports the measured numbers and never fails.
    repair: null,
  },
  LedgerEnforcement: {
    id: 'LedgerEnforcement',
    parameters: {},
    repair: 'Change each named tasks/lessons.md entry as its finding states. The Lessons Retro section of '
      + 'docs/reference-configs/agentic-development-flow.md is the contract for the fields and the Seen count.',
  },
  AdrContract: {
    id: 'AdrContract',
    parameters: {},
    repair: 'Keep only in-force archcontext.adr/v1 records under docs/adr/ with title, decidedAt and non-empty appliesTo; '
      + 'remove prose status fields, temporal rollout labels and stacked ## Amendment sections, and git rm superseded ADR files.',
  },
  CodeBoundaries: {
    id: 'CodeBoundaries',
    parameters: {
      pure_roots: 'repository path prefixes that must not import Node/Bun runtime I/O modules or call process-execution sinks',
      forbid_imports: 'rules of { from, to, fix? } banning imports from path prefix "from" into path prefix or bare specifier "to"',
      no_intra_layer_cycles: 'repository path prefixes whose direct child directories must not mutually import each other',
      retired_paths: 'repository paths that must not exist in the repository tree',
    },
    repair: 'Follow each violation Fix: line, or update .ai/harness/policy.json#rules.CodeBoundaries when an architectural boundary changes.',
  },
  StateBoundaries: {
    id: 'StateBoundaries',
    parameters: {},
    repair: 'Fix each reported state, layer, canonical-symbol, helper-projection, tier, or host-CLI boundary violation in the named file.',
  },
  CommentHygiene: {
    id: 'CommentHygiene',
    parameters: {
      max_block_lines: 'the maximum length of a contiguous block of added comment lines',
    },
    repair: 'Explain the code invariant, move work history to the issue, and give temporary comments an issue and removal condition.',
  },
} as const satisfies {
  readonly TestBudget: RuleEntry<keyof TestBudgetParameters>;
  readonly LedgerEnforcement: RuleEntry<never>;
  readonly AdrContract: RuleEntry<never>;
  readonly CodeBoundaries: RuleEntry<keyof CodeBoundariesParameters>;
  readonly StateBoundaries: RuleEntry<never>;
  readonly CommentHygiene: RuleEntry<keyof CommentHygieneParameters>;
};
