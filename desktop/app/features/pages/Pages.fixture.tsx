import "../../theme/fonts";
import { mount, signal, View } from "nsh";
import { Window } from "nsh/desktop";
import { artifactCardForPage, type PageVersionV1 } from "@rh/core/operator/pages";
import type {
  OperatorPagesV1,
  OperatorPageVersionV1,
} from "@rh/core/operator/pages-read";
import { Button } from "../../ui";
import { PagesPage } from "./PagesPage";

const repoA = "repo-a";
const repoB = "repo-b";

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
const sourceUrl = "https://claude.ai/artifact/SourceTwo_01";
const first = version("demo", "Demo page", 1, firstHtml);
const second: PageVersionV1 = {
  ...version("demo", "Demo page", 2, secondHtml),
  claude_artifact: {
    url: sourceUrl,
    version: 7,
    audience: "team",
  },
};
const other = version("other", "Other page", 1, otherHtml);

const repoBFirstHtml = "<!doctype html><html><body>Repo B page one</body></html>";
const repoBSecondHtml = "<!doctype html><html><body>Repo B page two</body></html>";
const repoBThirdHtml = "<!doctype html><html><body>Repo B page three</body></html>";
const bFirst = version("demo", "Repo B demo", 1, repoBFirstHtml);
const bSecond = version("demo", "Repo B demo", 2, repoBSecondHtml);
const bThird = version("demo", "Repo B demo", 3, repoBThirdHtml);

const pages: OperatorPagesV1 = {
  protocol: 1,
  kind: "operator_pages",
  repository_id: repoA,
  pages: [
    { name: "demo", versions: [first, second], card: artifactCardForPage(second) },
    { name: "other", versions: [other], card: artifactCardForPage(other) },
  ],
};

const pagesB: OperatorPagesV1 = {
  protocol: 1,
  kind: "operator_pages",
  repository_id: repoB,
  pages: [
    { name: "demo", versions: [bFirst, bSecond, bThird], card: artifactCardForPage(bThird) },
  ],
};

const byRepo: Readonly<Record<string, OperatorPagesV1>> = {
  [repoA]: pages,
  [repoB]: pagesB,
};

const htmlByKey: Readonly<Record<string, { readonly page: PageVersionV1; readonly html: string }>> = {
  [`${repoA}:demo:1`]: { page: first, html: firstHtml },
  [`${repoA}:demo:2`]: { page: second, html: secondHtml },
  [`${repoA}:other:1`]: { page: other, html: otherHtml },
  [`${repoB}:demo:1`]: { page: bFirst, html: repoBFirstHtml },
  [`${repoB}:demo:2`]: { page: bSecond, html: repoBSecondHtml },
  [`${repoB}:demo:3`]: { page: bThird, html: repoBThirdHtml },
};

let releaseRepoB: (() => void) | null = null;

const readPages = async (_origin: string, repositoryId: string) => {
  if (repositoryId === repoB) {
    await new Promise<void>((resolve) => {
      releaseRepoB = resolve;
    });
  }
  const found = byRepo[repositoryId];
  if (found === undefined) return { state: "unavailable" as const, reason: "page_not_found" };
  return { state: "ok" as const, value: found };
};

const readPageVersion = async (
  _origin: string,
  repositoryId: string,
  name: string,
  number: number,
) => {
  const found = htmlByKey[`${repositoryId}:${name}:${number}`];
  if (found === undefined) return { state: "unavailable" as const, reason: "page_not_found" };
  return {
    state: "ok" as const,
    value: {
      protocol: 1,
      kind: "operator_page_version",
      repository_id: repositoryId,
      page: found.page,
      card: artifactCardForPage(found.page),
      html: found.html,
    } satisfies OperatorPageVersionV1,
  };
};

const repository = signal(repoA);
const item = signal<string | null>(null);

mount(() => (
  <Window id="main" title="Pages">
    <View testID="pages-fixture-root" class="flex-1">
      <PagesPage
        origin="http://127.0.0.1:43210"
        repositoryId={repository()}
        item={item()}
        refreshTick={0}
        onOpen={(next) => item.set(next.item)}
        readPages={readPages}
        readPageVersion={readPageVersion}
      />
      <View class="flex-row gap-2 p-2">
        <Button testID="fixture-switch-repo" onPress={() => repository.set(repoB)}>
          Switch repo
        </Button>
        <Button
          testID="fixture-release-repo"
          onPress={() => {
            releaseRepoB?.();
            releaseRepoB = null;
          }}
        >
          Release repo
        </Button>
      </View>
    </View>
  </Window>
));
