import type { WorkerFamily } from "../home/home-view";

export type EnvironmentTone = "ok" | "attention" | "pending" | "neutral";

/** One problem in plain words. `prefill` is the message the drawer fills in; nothing is sent until the owner sends it. */
export interface EnvironmentFix {
  readonly id: string;
  readonly title: string;
  readonly impact: string;
  readonly prefill: string;
  /** Set once the recheck passes, for example "2 分钟前改好，复查通过". */
  readonly fixed: string | null;
  readonly handed: boolean;
}

export interface EnvironmentRuntime {
  readonly id: string;
  readonly family: WorkerFamily;
  readonly name: string;
  readonly tone: EnvironmentTone;
  readonly state: string;
  /** Sign-in state, for example "已登录". */
  readonly login: string | null;
  readonly version: string | null;
  readonly wake: string | null;
  readonly mail: string | null;
  readonly mcp: string | null;
  readonly actions: readonly string[];
}

export interface EnvironmentFact {
  readonly id: string;
  readonly tone: EnvironmentTone;
  readonly label: string;
  readonly value: string;
}

export interface EnvironmentToolCall {
  readonly tool: string;
  readonly target: string;
}

export interface EnvironmentChatTurn {
  readonly id: string;
  readonly prompt: string;
  readonly tools: readonly EnvironmentToolCall[];
  readonly change: readonly string[];
  readonly reply: string;
  readonly recheck: "passed" | "failed" | null;
}

export interface EnvironmentReclaim {
  readonly size: string;
  readonly what: string;
  readonly command: string;
}

/** Everything the environment page draws. The live page maps the setup snapshot, runtimes and seats into it. */
export interface EnvironmentView {
  readonly checked: string | null;
  readonly fixes: readonly EnvironmentFix[];
  readonly runtimes: readonly EnvironmentRuntime[];
  readonly seats: readonly EnvironmentFact[];
  readonly extras: readonly EnvironmentFact[];
  readonly reclaim: EnvironmentReclaim | null;
  readonly chat: readonly EnvironmentChatTurn[];
}

export function openFixes(view: EnvironmentView): number {
  return view.fixes.filter(fix => fix.fixed === null).length;
}

export function handedFixes(view: EnvironmentView): number {
  return view.fixes.filter(fix => fix.fixed === null && fix.handed).length;
}
