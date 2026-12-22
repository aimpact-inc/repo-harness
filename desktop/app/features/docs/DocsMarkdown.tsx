import { effect, Image, openUrl, signal, Text, View } from "nsh";
import type { WorkspaceLocation } from "../../api/location";
import { t } from "../../i18n";
import { CopyButton } from "../../components/CommandLine";
import {
  Badge,
  Card,
  CardDescription,
  Markdown,
  type MarkdownCustomNode,
  type MarkdownImage,
} from "../../ui";
import { docsLink, svgDataUrl } from "./docs-api";

export type MermaidRenderer = (
  id: string,
  source: string,
  mode: "light" | "dark",
) => Promise<string>;

function MermaidBlock(props: {
  readonly source: string;
  readonly mode: "light" | "dark";
  readonly renderMermaid?: MermaidRenderer;
}) {
  const rendered = signal<{ readonly key: string; readonly svg: string | null } | null>(null);

  effect(() => {
    const fn = props.renderMermaid;
    const key = `${props.mode}\n${props.source}`;
    if (!fn) {
      rendered.set({ key, svg: null });
      return;
    }
    let live = true;
    rendered.set(null);
    void fn("docs-mermaid", props.source, props.mode).then(
      (svg) => {
        if (live) rendered.set({ key, svg });
      },
      () => {
        if (live) rendered.set({ key, svg: null });
      },
    );
    return () => {
      live = false;
    };
  });

  const current = () => {
    const r = rendered();
    const key = `${props.mode}\n${props.source}`;
    return r && r.key === key ? r : null;
  };

  return (
    <Card variant="muted" size="xs">
      <View class="flex-row items-center justify-between gap-2">
        <Badge variant="outline">mermaid</Badge>
        <CopyButton label={t("docs.mermaid.copy")} value={props.source} />
      </View>
      <If
        when={props.renderMermaid}
        else={<Text class="font-mono text-sm text-foreground">{props.source}</Text>}
      >
        <If
          when={current()}
          else={<Text class="text-xs text-muted-foreground">{t("docs.mermaid.drawing")}</Text>}
        >
          {(state) => (
            <If
              when={state().svg}
              else={
                <View class="gap-2">
                  <Text class="text-sm text-danger-text">{t("docs.mermaid.failed")}</Text>
                  <Text class="font-mono text-sm text-foreground">{props.source}</Text>
                </View>
              }
            >
              {(svg) => (
                <Image
                  src={svgDataUrl(svg())}
                  accessibilityLabel={t("docs.mermaid.alt")}
                  class="w-full h-72 rounded-md bg-card border border-border object-contain"
                />
              )}
            </If>
          )}
        </If>
      </If>
    </Card>
  );
}

export interface DocsMarkdownProps {
  readonly text: string;
  readonly path: string;
  readonly mode: "light" | "dark";
  readonly onOpen: (next: WorkspaceLocation) => void;
  readonly renderMermaid?: MermaidRenderer;
}

export function DocsMarkdown(props: DocsMarkdownProps) {
  const handleLinkPress = (target: string) => {
    const link = docsLink(target, props.path);
    if (link.kind === "external") {
      void openUrl(link.href).catch(() => {});
    } else if (link.kind === "doc") {
      props.onOpen({ workspace: "docs", module: null, item: link.path });
    }
  };

  const renderCustom = (node: MarkdownCustomNode) => {
    const source = node.text ?? "";
    if (node.name === "mermaid") {
      return (
        <MermaidBlock
          source={source}
          mode={props.mode}
          renderMermaid={props.renderMermaid}
        />
      );
    }
    return (
      <Card variant="muted" size="xs">
        <Text class="font-mono text-sm text-foreground">{source}</Text>
      </Card>
    );
  };

  // A muted tile sized to its words: a long alt text wraps instead of running out of a one-line pill.
  const renderImage = (img: MarkdownImage) => (
    <Card variant="muted" size="xs" class="self-start">
      <CardDescription>{img.alt ? t("docs.image.alt", { alt: img.alt }) : t("docs.image")}</CardDescription>
    </Card>
  );

  return (
    <View testID="docs-markdown-body" class="gap-3">
      <Markdown
        markdown={props.text}
        onLinkPress={handleLinkPress}
        extensions={[{ name: "mermaid", language: "mermaid" }]}
        renderCustom={renderCustom}
        renderImage={renderImage}
      />
    </View>
  );
}
