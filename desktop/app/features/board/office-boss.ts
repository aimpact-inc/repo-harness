import { signal, type Accessor } from "nsh";
import { OperatorHost } from "repo-harness-native";
import { postDecodedWrite, type OperatorWriteFailure } from "../../api/write-result";
import {
  ADVISOR_BOSS_COMMAND_TABLE,
  type AdvisorBossCommand,
} from "../../contracts/src/core/board/advisor-boss-commands";
import {
  decodeAdvisorSeatSend,
  type AdvisorBossCommandRequestV1,
} from "../../contracts/src/core/board/advisor-seat";

const BOSS_COMMANDS_PATH = "/api/v1/seats/advisor/boss-commands";

export type BossCommandPost = AdvisorBossCommandRequestV1 & { readonly request_id: string };
export type BossCommandWrite = { readonly state: "sent" } | OperatorWriteFailure;
export type BossCommandWriter = (body: BossCommandPost) => Promise<BossCommandWrite>;

export const postBossCommand: BossCommandWriter = async (body) => {
  const answer = await postDecodedWrite(
    BOSS_COMMANDS_PATH,
    body as unknown as Record<string, unknown>,
    decodeAdvisorSeatSend,
    body.request_id,
  );
  return answer.state === "ok" ? { state: "sent" } : answer;
};

export type BossNotice = Exclude<BossCommandWrite, { readonly state: "sent" }> & {
  readonly command: AdvisorBossCommand;
};

export interface BossCommands {
  readonly cooldowns: Accessor<Partial<Readonly<Record<AdvisorBossCommand, number>>>>;
  readonly sending: Accessor<boolean>;
  readonly notice: Accessor<BossNotice | null>;
  readonly effect: Accessor<{ readonly command: AdvisorBossCommand; readonly at: number } | null>;
  readonly send: (command: AdvisorBossCommand) => void;
}

export function createBossCommands(
  repositoryId: Accessor<string>,
  parent: Accessor<number | null>,
  write: BossCommandWriter = postBossCommand,
): BossCommands {
  const cooldowns = signal<Partial<Readonly<Record<AdvisorBossCommand, number>>>>({});
  const sending = signal(false);
  const notice = signal<BossNotice | null>(null);
  const effect = signal<{ readonly command: AdvisorBossCommand; readonly at: number } | null>(null);
  let inFlight = false;

  const send = (command: AdvisorBossCommand) => {
    const p = parent();
    if (p === null || inFlight) return;
    inFlight = true;
    sending.set(true);
    notice.set(null);
    void write({
      request_id: OperatorHost.randomUuid(),
      repository_id: repositoryId(),
      parent: p,
      command,
    }).then((answer) => {
      inFlight = false;
      sending.set(false);
      const now = Date.now();
      if (answer.state === "sent") {
        cooldowns.set({
          ...cooldowns(),
          [command]: now + ADVISOR_BOSS_COMMAND_TABLE[command].cooldown_seconds * 1000,
        });
        effect.set({ command, at: now });
        return;
      }
      notice.set({ ...answer, command });
      if (answer.state === "refused" && answer.retry_after_seconds !== undefined) {
        cooldowns.set({
          ...cooldowns(),
          [command]: now + answer.retry_after_seconds * 1000,
        });
      }
    });
  };

  return { cooldowns, sending, notice, effect, send };
}
