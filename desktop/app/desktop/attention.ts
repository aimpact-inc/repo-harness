import { cleanup, computed, effect, Notifications } from "nsh";
import { OperatorHost } from "repo-harness-native";
import { waitingLabel, type HomeView, type HomeWait } from "../features/home/home-view";
import { t } from "../i18n";

/**
 * Tells the waits of Home on the Dock badge and in notifications, so the Dock never names an item that no page shows.
 * A press on a notification calls `onPress`, which opens the page with the list.
 */
export function announceWaits(home: () => HomeView, onPress: () => void): void {
  const badge = computed(() => waitingLabel(home()) ?? "?");
  effect(() => {
    void OperatorHost.setDockBadge(badge()).catch(() => {});
  });

  const seen = new Set<string>();
  const reported = new Set<string>();
  effect(() => {
    const { gap, reading, repositories, waits } = home();
    if (gap !== null || reading) return;
    // After a service start the repositories report one by one. The first report of each holds waits that are not new.
    const fresh = waits.filter((wait) => reported.has(wait.repository) && !seen.has(wait.id));
    for (const wait of waits) seen.add(wait.id);
    for (const repo of repositories) reported.add(repo.id);
    if (fresh.length > 0) void notify(fresh);
  });

  try {
    cleanup(Notifications.on("press", onPress));
  } catch {
    // Headless or unsigned builds may not support notification listeners.
  }
}

async function notify(fresh: readonly HomeWait[]): Promise<void> {
  try {
    const permission = await Notifications.permission();
    if (permission === "unavailable" || permission === "denied") return;
    if (permission === "default" && (await Notifications.requestPermission()) !== "granted") return;
    const first = fresh[0]!;
    await Notifications.show({
      id: `wait:${first.id}`,
      title: fresh.length === 1 ? "Repo Harness" : t("home.notify.many", { count: fresh.length }),
      body: `${first.title}\n${first.context}`,
    });
  } catch {
    // An unsigned macOS build has no notifications. The Dock badge still shows the count.
  }
}
