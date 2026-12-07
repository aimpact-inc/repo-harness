import { effect, Image, openUrl, signal, Text, View } from "nsh";
import { TextView, type TextViewCustomNode, type TextViewImage } from "nsh/base";
import { OperatorHost } from "repo-harness-native";
import type { WorkspaceLocation } from "../../api/location";
import { t } from "../../i18n";
import { FONT_MONO } from "../../theme/fonts";
import { CopyButton, RhBadge, RhButton, RhCard, RhStatusDot } from "../../legacy-ui";
import {
  createCapabilityDiagramValidator,
  diagramSourceIssues,
  docsLink,
  svgDataUrl,
  type DiagramCheck,
  type DiagramValidator,
} from "./docs-api";

export type MermaidRenderer = (
  id: string,
  source: string,
  mode: "light" | "dark",
) => Promise<string>;

const DIAGRAM_LANGUAGE = "eraser-diagram";
const DIAGRAM_REFRESH_MS = 5_000;

function diagramStatusNote(check: DiagramCheck): string {
  switch (check.state) {
    case "capability_missing":
      return t("docs.diagram.capability_missing");
    case "browser_missing":
      return t("docs.diagram.browser_missing");
    case "pending":
      return t("docs.diagram.pending");
    case "failed":
      return t(`docs.diagram.failed.${check.reason}`);
    default:
      return "";
  }
}

function DiagramBlock(props: {
  readonly source: string;
  readonly validate: DiagramValidator;
}) {
  const checked = signal<{ readonly source: string; readonly check: DiagramCheck } | null>(null);
  const round = signal(0);

  effect(() => {
    const src = props.source;
    const validate = props.validate;
    const _r = round();
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (check: DiagramCheck) => {
      if (!live) return;
      checked.set({ source: src, check });
      if (check.state === "pending" || (check.state === "image" && check.stale)) {
        timer = setTimeout(() => round.update((n) => n + 1), DIAGRAM_REFRESH_MS);
      }
    };

    const own = diagramSourceIssues(src, null);
    if (own.issues.length > 0) {
      finish({ state: "invalid", issues: own.issues });
    } else {
      void validate(own.document).then(finish, () => finish({ state: "capability_missing" }));
    }

    return () => {
      live = false;
      clearTimeout(timer);
    };
  });

  const current = () => {
    const c = checked();
    return c && c.source === props.source ? c.check : null;
  };

  return (
    <RhCard class="p-3.5 gap-2.5 bg-recessed">
      <If
        when={current()}
        else={<Text class="text-[12px] text-muted-foreground">{t("docs.diagram.checking")}</Text>}
      >
        {(check) => (
          <View class="gap-2">
            <If when={check().state === "valid"}>
              <Text class="text-[12px] text-muted-foreground">{t("docs.diagram.valid")}</Text>
            </If>
            <If when={check().state === "image"}>
              <View class="gap-2">
                <If when={(check() as Extract<DiagramCheck, { state: "image" }>).stale}>
                  <Text class="text-[13px] text-warning-text">{t("docs.diagram.stale")}</Text>
                </If>
                <Image
                  src={svgDataUrl((check() as Extract<DiagramCheck, { state: "image" }>).svg)}
                  accessibilityLabel={t("docs.diagram.alt")}
                  class="w-full h-72 rounded-md bg-card border border-border object-contain"
                />
                <View class="flex-row items-center gap-2">
                  <RhButton
                    size="sm"
                    variant="outline"
                    label={t("docs.diagram.export")}
                    onPress={() => {
                      void OperatorHost.saveSvgFile(
                        "diagram.svg",
                        (check() as Extract<DiagramCheck, { state: "image" }>).svg,
                      );
                    }}
                  />
                </View>
              </View>
            </If>
            <If when={check().state === "invalid"}>
              <View class="gap-1.5">
                <Text class="text-[13px] text-danger-text">{t("docs.diagram.invalid")}</Text>
                <Each of={(check() as Extract<DiagramCheck, { state: "invalid" }>).issues} key={(_i, idx) => String(idx)}>
                  {(issue) => (
                    <Text class="text-[13px] text-foreground">
                      {t("docs.diagram.issue", {
                        element: issue().element,
                        field: issue().field,
                        fix: issue().fix,
                      })}
                    </Text>
                  )}
                </Each>
              </View>
            </If>
            <If
              when={
                check().state !== "valid" &&
                check().state !== "image" &&
                check().state !== "invalid"
              }
            >
              <Text class="text-[12px] text-muted-foreground">
                {diagramStatusNote(check())}
              </Text>
            </If>
            <If when={check().state !== "image"}>
              <View class="rounded-md border border-hairline bg-card p-3 gap-2">
                <Text class="text-[13px] text-foreground" style={{ fontFamily: FONT_MONO }}>
                  {props.source}
                </Text>
                <CopyButton label="Copy source" value={props.source} />
              </View>
            </If>
          </View>
        )}
      </If>
    </RhCard>
  );
}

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
    <RhCard class="p-3.5 gap-2.5 bg-recessed">
      <View class="flex-row items-center justify-between gap-2">
        <RhBadge tone="neutral" mono label="mermaid" />
        <CopyButton label="Copy Mermaid" value={props.source} />
      </View>
      <If
        when={props.renderMermaid}
        else={
          <Text class="text-[13px] text-foreground" style={{ fontFamily: FONT_MONO }}>
            {props.source}
          </Text>
        }
      >
        <If
          when={current()}
          else={<Text class="text-[12px] text-muted-foreground">{t("docs.mermaid.drawing")}</Text>}
        >
          {(state) => (
            <If
              when={state().svg}
              else={
                <View class="gap-2">
                  <Text class="text-[13px] text-danger-text">{t("docs.mermaid.failed")}</Text>
                  <Text class="text-[13px] text-foreground" style={{ fontFamily: FONT_MONO }}>
                    {props.source}
                  </Text>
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
    </RhCard>
  );
}

export interface DocsMarkdownProps {
  readonly text: string;
  readonly path: string;
  readonly origin: string | null;
  readonly mode: "light" | "dark";
  readonly onOpen: (next: WorkspaceLocation) => void;
  readonly renderMermaid?: MermaidRenderer;
  readonly validateDiagram?: DiagramValidator;
}

export function DocsMarkdown(props: DocsMarkdownProps) {
  const validator = (): DiagramValidator =>
    props.validateDiagram ?? createCapabilityDiagramValidator(props.origin);

  const handleLinkPress = (target: string) => {
    const link = docsLink(target, props.path);
    if (link.kind === "external") {
      void openUrl(link.href).catch(() => {});
    } else if (link.kind === "doc") {
      props.onOpen({ workspace: "docs", module: null, item: link.path });
    }
  };

  const renderCustom = (node: TextViewCustomNode) => {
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
    if (node.name === DIAGRAM_LANGUAGE) {
      return <DiagramBlock source={source} validate={validator()} />;
    }
    return (
      <RhCard class="p-3 bg-recessed">
        <Text class="text-[13px] text-foreground" style={{ fontFamily: FONT_MONO }}>
          {source}
        </Text>
      </RhCard>
    );
  };

  const renderImage = (img: TextViewImage) => (
    <View class="flex-row items-center gap-1.5 rounded-md border border-border bg-recessed px-2.5 py-1.5">
      <RhStatusDot tone="neutral" />
      <Text class="text-[12px] text-muted-foreground">
        {img.alt ? t("docs.image.alt", { alt: img.alt }) : t("docs.image")}
      </Text>
    </View>
  );

  return (
    <View testID="docs-markdown-body" class="gap-3">
      <TextView
        markdown={props.text}
        options={{ html: false, math: false }}
        selectable
        links="report"
        onLinkPress={(e) => handleLinkPress(e.url)}
        codeBlockActions={[{ id: "copy" }]}
        extensions={[
          { name: "mermaid", language: "mermaid" },
          { name: DIAGRAM_LANGUAGE, language: DIAGRAM_LANGUAGE },
        ]}
        renderCustom={renderCustom}
        renderImage={renderImage}
      />
    </View>
  );
}
