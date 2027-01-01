import { signal } from "nsh";
import type { OperatorStore } from "../api/client";
import { CodeDock, CodeShell } from "../features/conversation/code-dock";
import { openShell } from "../features/conversation/conversation-api";
import { showCodeFailure } from "../features/conversation/code-failure";
import { t } from "../i18n";
import { Button, Icon, Tooltip } from "../ui";

/** Opens a shell in the checkout of the shown repository. It stands beside the tabs, so it stays in view when they scroll. */
export function NewTerminal(props: { readonly store: OperatorStore }) {
  const opened = CodeShell();
  const dock = CodeDock();
  const running = signal(false);
  const writable = () => props.store.repositories().some((repo) =>
    repo.repository_id === props.store.code()?.repositoryId && repo.access_mode === "read_write");
  const press = async () => {
    const repositoryId = props.store.code()?.repositoryId;
    if (!repositoryId || running()) return;
    running.set(true);
    const { threadId, refusal } = await openShell(repositoryId);
    running.set(false);
    if (threadId === null) return showCodeFailure("code.newTerminal.failed", refusal);
    opened?.set({ repositoryId, threadId });
    // An area without a terminal still waits for the one that was asked for. Let it show the new shell.
    if (props.store.code()?.repositoryId === repositoryId && !dock?.()) props.store.setCode({ repositoryId, binding: null });
  };
  return (
    <If when={writable()}>
      <Tooltip content={t("code.newTerminal")} placement="bottom">
        <Button testID="code-new-terminal" variant="ghost" size="icon-sm" class="shrink-0" loading={running()}
          accessibilityLabel={t("code.newTerminal")} onPress={() => void press()}>
          <If when={!running()}><Icon name="plus" class="text-muted-foreground" /></If>
        </Button>
      </Tooltip>
    </If>
  );
}
