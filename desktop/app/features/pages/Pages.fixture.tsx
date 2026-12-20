import "../../theme/fonts";
import { mount, signal, View } from "nsh";
import { Window } from "nsh/desktop";
import { artifactCardForPage, type PageVersionV1 } from "@rh/core/operator/pages";
import type {
  OperatorPagesV1,
  OperatorPageVersionV1,
} from "@rh/core/operator/pages-read";
import { PagesPage } from "./PagesPage";

const repoId = "repo-a";

function version(name: string, title: string, number: number, html: string): PageVersionV1 {
  return {
    protocol: 1,
    kind: "repo-harness.page-version",
    name,
    version: number,
    title,
    size_bytes: new TextEncoder().encode(html).length,
    sha256: "a".repeat(64),
    path: `.repo-harness/artifacts/${name}/v${String(number).padStart(4, "0")}.html`,
    created_at: "2026-12-19T00:00:00.000Z",
  };
}

const firstHtml = "<!doctype html><html><body>Page source one</body></html>";
const secondHtml = "<!doctype html><html><body>Page source two</body></html>";
const otherHtml = "<!doctype html><html><body>Other page source</body></html>";
const first = version("demo", "Demo page", 1, firstHtml);
const second = version("demo", "Demo page", 2, secondHtml);
const other = version("other", "Other page", 1, otherHtml);

const pages: OperatorPagesV1 = {
  protocol: 1,
  kind: "operator_pages",
  repository_id: repoId,
  pages: [
    { name: "demo", versions: [first, second], card: artifactCardForPage(second) },
    { name: "other", versions: [other], card: artifactCardForPage(other) },
  ],
};

const htmlByKey: Readonly<Record<string, { readonly page: PageVersionV1; readonly html: string }>> = {
  "demo:1": { page: first, html: firstHtml },
  "demo:2": { page: second, html: secondHtml },
  "other:1": { page: other, html: otherHtml },
};

const readPages = async () => ({ state: "ok" as const, value: pages });
const readPageVersion = async (_origin: string, _repo: string, name: string, number: number) => {
  const found = htmlByKey[`${name}:${number}`];
  if (found === undefined) return { state: "unavailable" as const, reason: "page_not_found" };
  return {
    state: "ok" as const,
    value: {
      protocol: 1,
      kind: "operator_page_version",
      repository_id: repoId,
      page: found.page,
      card: artifactCardForPage(found.page),
      html: found.html,
    } satisfies OperatorPageVersionV1,
  };
};

const item = signal<string | null>(null);

mount(() => (
  <Window id="main" title="Pages">
    <View testID="pages-fixture-root" class="flex-1">
      <PagesPage
        origin="http://127.0.0.1:43210"
        repositoryId={repoId}
        item={item()}
        refreshTick={0}
        onOpen={(next) => item.set(next.item)}
        readPages={readPages}
        readPageVersion={readPageVersion}
      />
    </View>
  </Window>
));
