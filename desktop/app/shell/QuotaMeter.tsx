import { Text, View } from "nsh";
import { weeklyRemainingAtMost, type QuotaAccount, type QuotaState } from "@rh/core/board/seats-dispatch/quota";
import { AgentMark, type AgentMarkName } from "../components/AgentMark";
import type { QuotaController } from "../features/board/quota-api";
import { HOST_NAME } from "../features/conversation/thread-list";
import { t } from "../i18n";
import { Button, Tooltip } from "../ui";

const METERS: readonly { readonly account: QuotaAccount; readonly mark: AgentMarkName; readonly name: string }[] = [
  { account: "claude", mark: "claude", name: HOST_NAME.claude },
  { account: "chatgpt", mark: "codex", name: HOST_NAME.codex },
  { account: "agy_gemini", mark: "antigravity", name: HOST_NAME.agy },
];

const INK: Readonly<Partial<Record<QuotaState, string>>> = {
  exhausted: "text-danger-text",
  tight: "text-warning-text",
};

/** What is left of this week's quota at each maker. A press opens the quota area. */
export function QuotaMeter(props: {
  readonly quota: QuotaController;
  readonly vertical: boolean;
  readonly onOpen: () => void;
}) {
  const read = (id: QuotaAccount) => {
    const view = props.quota.view();
    const account = view.kind === "ready" ? view.report.accounts.find((row) => row.account === id) : undefined;
    const left = weeklyRemainingAtMost(account);
    return account && left !== null ? { left: Math.max(0, Math.round(left)), state: account.state } : null;
  };
  return (
    <View testID="rail-quota" class={`items-center ${props.vertical ? "flex-col" : "ml-auto flex-row"}`}>
      {METERS.map(({ account, mark, name }) => {
        const label = () => {
          const now = read(account);
          return now === null
            ? t("rail.quota.unread", { account: name })
            : t("rail.quota.left", { account: name, percent: now.left, state: t(`setup.quota.state.${now.state}`) });
        };
        return (
          <Tooltip content={label()} placement={props.vertical ? "right" : "top"}>
            <Button testID={`rail-quota-${mark}`} variant="ghost" size="xs" class="gap-1 px-1"
              accessibilityLabel={label()} onPress={props.onOpen}>
              <AgentMark agent={mark} />
              <Text class={`text-xs font-medium tabular-nums ${INK[read(account)?.state ?? "unknown"] ?? "text-muted-foreground"}`}>
                {read(account) === null ? "–" : `${read(account)!.left}%`}
              </Text>
            </Button>
          </Tooltip>
        );
      })}
    </View>
  );
}
