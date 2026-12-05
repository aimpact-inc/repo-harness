import { UrlScheme } from "nsh";
import { OperatorHost } from "repo-harness-native";

export interface DeepLinkController {
  readonly stop: () => void;
  readonly markReady: () => void;
  readonly markError: () => void;
}

/**
 * Buffers deep links (`repo-harness://console/#<fragment>`) during startup and
 * delivers validated fragments only once the host is ready (never while showing
 * a startup error).
 */
export function attachDeepLinkHandler(
  onNavigateFragment: (fragment: string) => void,
): DeepLinkController {
  let ready = false;
  let hasError = false;
  let pendingFragment: string | null = null;

  const handleRawUrl = (rawUrl: string) => {
    const fragment = OperatorHost.parseDeepLink(rawUrl);
    if (fragment === null) {
      console.error(`Ignored deep link: not repo-harness://console/#<fragment>: ${rawUrl.slice(0, 200)}`);
      return;
    }
    if (hasError) {
      console.error("Ignored deep link: the console is not running");
      return;
    }
    if (!ready) {
      pendingFragment = fragment;
      return;
    }
    onNavigateFragment(fragment);
  };

  const initial = UrlScheme.url();
  if (initial !== null) {
    handleRawUrl(initial);
  }

  const unlisten = UrlScheme.on("open", ({ url }) => {
    handleRawUrl(url);
  });

  return {
    stop: () => unlisten(),
    markReady: () => {
      hasError = false;
      ready = true;
      if (pendingFragment !== null) {
        const next = pendingFragment;
        pendingFragment = null;
        onNavigateFragment(next);
      }
    },
    markError: () => {
      hasError = true;
      ready = false;
      pendingFragment = null;
    },
  };
}
