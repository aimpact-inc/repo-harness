import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const checkUi = (await import(join(ROOT, "desktop/scripts/check-ui.mjs"))) as {
  listScreenFiles: () => string[];
  layeringFailures: (sources?: Record<string, string>) => Promise<string[]>;
  ruleViolations: (src: string) => Promise<string[]>;
};

describe("desktop check-ui layering gate", () => {
  test("routes shared controls and icons through the app UI entry", async () => {
    for (const source of [
      'import { Button } from "nsh-design";',
      'export { Icon } from "nsh-design/icons";',
      'const kit = import("nsh-design");',
    ]) {
      expect(await checkUi.ruleViolations(source)).toContain("imports nsh-design outside app/ui");
    }
    expect(await checkUi.ruleViolations('import { Button } from "../../ui";')).toEqual([]);
  });

  test("allows TitleBar-only imports from nsh/base with either quote style", async () => {
    expect(await checkUi.ruleViolations(`import { TitleBar } from "nsh/base";`)).toEqual([]);
    expect(await checkUi.ruleViolations(`import { TitleBar } from 'nsh/base';`)).toEqual([]);
  });

  test("rejects single-quoted, namespace, default, and aliased nsh/base control imports", async () => {
    expect(await checkUi.ruleViolations(`import { Button } from 'nsh/base';`)).toContain("imports a control from nsh/base");
    expect(await checkUi.ruleViolations(`import * as Base from "nsh/base";`)).toContain("imports a control from nsh/base");
    expect(await checkUi.ruleViolations(`import Base, { TitleBar } from 'nsh/base';`)).toContain("imports a control from nsh/base");
    expect(await checkUi.ruleViolations(`import { Button as TitleBar } from "nsh/base";`)).toContain("imports a control from nsh/base");
  });

  test("rejects single-quoted, subpath, and namespace legacy-ui imports", async () => {
    expect(await checkUi.ruleViolations(`import { RhButton } from '../legacy-ui';`)).toContain("imports app/legacy-ui");
    expect(await checkUi.ruleViolations(`import { RhButton } from "../legacy-ui/RhButton";`)).toContain("imports app/legacy-ui");
    expect(await checkUi.ruleViolations(`import * as Legacy from '../../legacy-ui/index';`)).toContain("imports app/legacy-ui");
  });

  test("rejects arbitrary value classes and standalone arbitrary properties", async () => {
    expect(await checkUi.ruleViolations(`<View class="w-[42px]" />`)).toContain("writes an arbitrary [...] class");
    expect(await checkUi.ruleViolations(`<View class="[width:42px]" />`)).toContain("writes an arbitrary [...] class");
    expect(await checkUi.ruleViolations(`<View class="hover:[--gap:8px]" />`)).toContain("writes an arbitrary [...] class");
    expect(await checkUi.ruleViolations(`type Pair = [width: number, height: number];`)).toEqual([]);
  });

  test("rejects raw hex and rgb()/rgba() color literals", async () => {
    expect(await checkUi.ruleViolations(`const c = "#112233";`)).toContain("writes a hex or rgb() color literal");
    expect(await checkUi.ruleViolations(`const c = "rgb(10, 20, 30)";`)).toContain("writes a hex or rgb() color literal");
    expect(await checkUi.ruleViolations(`const c = 'rgba(10, 20, 30, 0.5)';`)).toContain("writes a hex or rgb() color literal");
    expect(await checkUi.ruleViolations(`const c = "rgb(+255, 0, 0)";`)).toContain("writes a hex or rgb() color literal");
    expect(await checkUi.ruleViolations(`const c = "rgb(255 none 0 / 50%)";`)).toContain("writes a hex or rgb() color literal");
    expect(await checkUi.ruleViolations(`const c = "rgb(from #f00 r g b)";`)).toContain("writes a hex or rgb() color literal");
  });

  test("rejects nsh/base and legacy-ui imports written without whitespace", async () => {
    expect(await checkUi.ruleViolations(`import{Button}from "nsh/base";`)).toContain("imports a control from nsh/base");
    expect(await checkUi.ruleViolations(`import{RhButton}from"../legacy-ui";`)).toContain("imports app/legacy-ui");
    expect(await checkUi.ruleViolations(`import{TitleBar}from"nsh/base";`)).toEqual([]);
  });

  test("rejects an arbitrary value with quotes inside the class string", async () => {
    expect(await checkUi.ruleViolations(`<Text class="font-['Fira_Code'] text-sm" />`)).toContain("writes an arbitrary [...] class");
  });

  test("reads class values from TSX syntax in every lexical context", async () => {
    const arbitrary = "writes an arbitrary [...] class";
    expect(await checkUi.ruleViolations(`<View class="\n  w-[42px]\n" />`)).toContain(arbitrary);
    expect(await checkUi.ruleViolations("<View class={`w-[${width}px]`} />")).toContain(arbitrary);
    expect(await checkUi.ruleViolations(`const a = <Text>don't</Text>;\nconst b = <View class="w-[1px]" />;`)).toContain(arbitrary);
    expect(await checkUi.ruleViolations(`const a = <Text>https://x.y</Text>;\nconst b = <View class="w-[1px]" />;`)).toContain(arbitrary);
    expect(await checkUi.ruleViolations(`const re = /[/*]+/;\nconst b = <View class="w-[1px]" />;`)).toContain(arbitrary);
    expect(await checkUi.ruleViolations(`const s = 'import{Button}from"nsh/base"';`)).toEqual([]);
    expect(await checkUi.ruleViolations(`const label = 'Array-shaped example: v2-[build-id]';`)).toContain(arbitrary);
  });

  test("passes tuple types and colors named in comments", async () => {
    expect(
      await checkUi.ruleViolations(`type Size = [width:number];\n// tinted like rgb(10, 20, 30)\n/* rgba(0, 0, 0, 0.5) */`),
    ).toEqual([]);
  });

  test("rejects a Text without a color, except a span in a colored Text", async () => {
    const rule = "writes a Text without a text color";
    expect(await checkUi.ruleViolations(`const a = <Text class="text-sm font-medium">repo</Text>;`)).toContain(rule);
    expect(await checkUi.ruleViolations(`const a = <Text>repo</Text>;`)).toContain(rule);
    expect(await checkUi.ruleViolations(`const a = <Text class="text-sm text-foreground">at <Text class="font-mono">main</Text></Text>;`)).toEqual([]);
    expect(await checkUi.ruleViolations(`const a = <Text class="text-sm" style={{ color: tone }}>repo</Text>;`)).toEqual([]);
    expect(await checkUi.ruleViolations("const a = <Text class={`text-sm ${INK[tone]}`}>repo</Text>;")).toEqual([]);
  });

  test("rejects a hand-built segmented control and a page title outside PageHeader", async () => {
    expect(await checkUi.ruleViolations(`const a = <View class="flex-row items-center rounded-lg bg-muted p-1" />;`))
      .toContain("builds its own segmented control (use SegmentedControl or Tabs)");
    const title = `export const Title = () => <Text role="header" class="text-xl text-strong">Docs</Text>;`;
    expect(await checkUi.layeringFailures({ "app/features/demo/Page.tsx": title, "app/components/PageHeader.tsx": title }))
      .toEqual(["app/features/demo/Page.tsx: writes its own page title (use PageHeader) (compose app/ui instead)"]);
  });

  describe("legacy taint over the import graph", () => {
    const HELPER = "app/api/demo-panel.tsx";
    const helper = `import { RhCard } from "../legacy-ui";\nexport const Panel = () => <RhCard />;`;
    const failure = (file: string, chain: string) =>
      `${file}: imports legacy code: ${file} → ${chain} (compose app/ui instead)`;

    test("passes a type-only import of a tainted module", async () => {
      const page = `import type { PanelProps } from "../../api/demo-panel";\nimport { type Tone } from "../../api/demo-panel";\nexport const Page = () => <View />;`;
      expect(await checkUi.layeringFailures({ "app/features/demo/Page.tsx": page, [HELPER]: helper })).toEqual([]);
    });

    test("taints a re-export, an export * and a template import() of a tainted module", async () => {
      const sources = {
        "app/features/demo/Named.tsx": `export { Panel as Box } from "../../api/demo-panel";`,
        "app/features/demo/Star.tsx": `export * from "../../api/demo-panel";`,
        "app/features/demo/Lazy.tsx": "export const load = () => import(`../../api/demo-panel`);",
        "app/features/demo/Page.tsx": `import { Box } from "./Named";\nexport const Page = () => <Box />;`,
        [HELPER]: helper,
      };
      expect(await checkUi.layeringFailures(sources)).toEqual([
        failure("app/features/demo/Lazy.tsx", `${HELPER} → app/legacy-ui`),
        failure("app/features/demo/Named.tsx", `${HELPER} → app/legacy-ui`),
        failure("app/features/demo/Page.tsx", `app/features/demo/Named.tsx → ${HELPER} → app/legacy-ui`),
        failure("app/features/demo/Star.tsx", `${HELPER} → app/legacy-ui`),
      ]);
    });

    test("passes taint through non-screen modules and stops it at the kit", async () => {
      const sources = {
        "app/api/legacy-helper.ts": `export { RhCard } from "../legacy-ui";`,
        "app/ui/button.tsx": `import { Button as BaseButton } from "nsh/base";\nexport const Button = BaseButton;`,
        "app/features/demo/Kit.tsx": `import { Button } from "../../ui/button";\nexport const Kit = () => <Button />;`,
        "app/features/demo/Page.tsx": `import { RhCard } from "../../api/legacy-helper";\nexport const Page = () => <RhCard />;`,
      };
      expect(await checkUi.layeringFailures(sources)).toEqual([
        failure("app/features/demo/Page.tsx", "app/api/legacy-helper.ts → app/legacy-ui"),
      ]);
    });
  });

  describe("class values the base caught", () => {
    const arbitrary = "writes an arbitrary [...] class";

    test("reads a JSX prop spread", async () => {
      expect(await checkUi.ruleViolations(`const p = { class: "w-[1px]" };\nconst a = <View {...p} />;`)).toContain(arbitrary);
      expect(await checkUi.ruleViolations(`const a = <View {...{ contentClass: "w-[1px]" }} />;`)).toContain(arbitrary);
    });

    test("reads the props a local component receives", async () => {
      const src = `function Box(props: { tone: string }) { return <View class={props.tone} />; }\nconst a = <Box tone="w-[1px]" />;`;
      const destructured = `const Box = ({ tone }: { tone: string }) => <View class={tone} />;\nconst a = <Box tone="w-[1px]" />;`;
      expect(await checkUi.ruleViolations(src)).toContain(arbitrary);
      expect(await checkUi.ruleViolations(destructured)).toContain(arbitrary);
    });

    test("reads a reassigned variable", async () => {
      expect(await checkUi.ruleViolations(`let c = "p-2";\nc = "w-[1px]";\nconst a = <View class={c} />;`)).toContain(arbitrary);
    });

    test("rejects an arbitrary class constant defined in a scanned screen module", async () => {
      const sources = {
        "app/features/demo/styles.ts": `export const BOX = "w-[42px]";`,
        "app/features/demo/Page.tsx": `import { BOX } from "./styles";\nexport const Page = () => <View class={BOX} />;`,
      };
      expect(await checkUi.layeringFailures(sources)).toEqual([
        `app/features/demo/styles.ts: ${arbitrary} (compose app/ui instead)`,
      ]);
    });

    test("rejects arbitrary class literals in theme modules, App.tsx, fixtures, test-entries and *.test.* files", async () => {
      expect(
        await checkUi.layeringFailures({
          "app/theme/shared-layout.ts": `export const PANEL_WIDTH = "w-[42px]";`,
          "app/features/demo/Page.tsx": `import { View } from "nsh";\nimport { PANEL_WIDTH } from "../../theme/shared-layout";\nexport const Page = () => <View class={PANEL_WIDTH} />;`,
        }),
      ).toEqual([`app/theme/shared-layout.ts: ${arbitrary} (compose app/ui instead)`]);
      expect(
        await checkUi.layeringFailures({
          "app/App.tsx": `import { View } from "nsh";\nexport const App = () => <View class="w-[42px]" />;`,
        }),
      ).toEqual([`app/App.tsx: ${arbitrary} (compose app/ui instead)`]);
      expect(
        await checkUi.layeringFailures({
          "app/features/worktrees/panel-layout.fixture.ts": `export const PANEL_WIDTH = "w-[42px]";`,
          "app/features/worktrees/WorktreesPage.tsx": `import { View } from "nsh";\nimport { PANEL_WIDTH } from "./panel-layout.fixture";\nexport const WorktreesPage = () => <View class={PANEL_WIDTH} />;`,
        }),
      ).toEqual([`app/features/worktrees/panel-layout.fixture.ts: ${arbitrary} (compose app/ui instead)`]);
      expect(
        await checkUi.layeringFailures({
          "app/theme/panel-layout.fixture.ts": `export const PANEL_WIDTH = "w-[42px]";`,
          "app/features/demo/Page.tsx": `import { View } from "nsh";\nimport { PANEL_WIDTH } from "../../theme/panel-layout.fixture";\nexport const Page = () => <View class={PANEL_WIDTH} />;`,
        }),
      ).toEqual([`app/theme/panel-layout.fixture.ts: ${arbitrary} (compose app/ui instead)`]);
      expect(
        await checkUi.layeringFailures({
          "app/test-entries/panel-layout.ts": `export const PANEL_WIDTH = "w-[42px]";`,
          "app/features/worktrees/WorktreesPage.tsx": `import { View } from "nsh";\nimport { PANEL_WIDTH } from "../../test-entries/panel-layout";\nexport const WorktreesPage = () => <View class={PANEL_WIDTH} />;`,
        }),
      ).toEqual([`app/test-entries/panel-layout.ts: ${arbitrary} (compose app/ui instead)`]);
      expect(
        await checkUi.layeringFailures({
          "app/features/demo/panel.test.ts": `export const PANEL_WIDTH = "w-[42px]";`,
          "app/features/demo/Page.tsx": `import { View } from "nsh";\nimport { PANEL_WIDTH } from "./panel.test";\nexport const Page = () => <View class={PANEL_WIDTH} />;`,
        }),
      ).toEqual([`app/features/demo/panel.test.ts: ${arbitrary} (compose app/ui instead)`]);
      expect(
        await checkUi.layeringFailures({
          "app/ui/button.tsx": `export const cls = "w-[42px]";`,
          "app/contracts/shims/ambient.d.ts": `export type Width = "w-[42px]";`,
        }),
      ).toEqual([]);
    });

    test("reads a class a component forwards through a render helper, a default or an assignment to its props", async () => {
      expect(await checkUi.ruleViolations(`const render = (tone: string) => <View class={tone} />;\nfunction Box(props: { tone: string }) { return render(props.tone); }\nconst a = <Box tone="w-[1px]" />;`)).toContain(arbitrary);
      expect(await checkUi.ruleViolations(`const render = ({ tone }: { tone: string }) => <View class={tone} />;\nfunction Box(props: { tone: string }) { return render({ tone: props.tone }); }\nconst a = <Box tone="w-[1px]" />;`)).toContain(arbitrary);
      expect(await checkUi.ruleViolations(`function Box({ alt, tone = alt }: { alt?: string; tone?: string }) { return <View class={tone} />; }\nconst a = <Box alt="w-[1px]" />;`)).toContain(arbitrary);
      expect(await checkUi.ruleViolations(`function Box({ alt }: { alt?: string }) { const { tone = alt } = {} as { tone?: string }; return <View class={tone} />; }\nconst a = <Box alt="w-[1px]" />;`)).toContain(arbitrary);
      expect(await checkUi.ruleViolations(`function Box(props: { tone?: string }) { props = { tone: "w-[1px]" }; return <View class={props.tone} />; }\nconst a = <Box />;`)).toContain(arbitrary);
    });

    test("keeps a catch variable, a static block var and a var over a parameter in their own scopes", async () => {
      expect(await checkUi.ruleViolations(`let cls = "p-2";\nfunction f() { try {} catch (cls) {} cls = "w-[1px]"; }\nconst a = <View class={cls} />;`)).toContain(arbitrary);
      expect(await checkUi.ruleViolations(`let cls = "p-2";\nfunction f() { class K { static { var cls = "p-1"; } } cls = "w-[1px]"; }\nconst a = <View class={cls} />;`)).toContain(arbitrary);
      expect(await checkUi.ruleViolations(`function Box(props: { tone: string }) { var props: { tone: string }; return <View class={props.tone} />; }\nconst a = <Box tone="w-[1px]" />;`)).toContain(arbitrary);
    });

    test("follows the body-bearing implementation of an overloaded local component", async () => {
      const src = `function Box(props: { tone: string }): JSX.Element;\nfunction Box(props: { tone: string }) { return <View class={props.tone} />; }\nconst a = <Box tone="w-[1px]" />;`;
      expect(await checkUi.ruleViolations(src)).toContain(arbitrary);
    });

    test("carries an unresolved selection through nested rest and computed destructuring", async () => {
      const rest = `function Box(props: { tone: string }) { const [, ...[cls]] = ["p-2", props.tone]; return <View class={cls} />; }\nconst a = <Box tone="w-[1px]" />;`;
      const computed = `function Box(props: { tone: string; k: "a" | "b" }) { const { [props.k]: { cls } } = { cls: "p-2", b: { cls: props.tone } }; return <View class={cls} />; }\nconst a = <Box tone="w-[1px]" k="b" />;`;
      expect(await checkUi.ruleViolations(rest)).toContain(arbitrary);
      expect(await checkUi.ruleViolations(computed)).toContain(arbitrary);
    });

    test("rejects arbitrary classes routed through argument member writes, inherited __proto__ or destructuring defaults", async () => {
      const box = (renderBody: string, call = `render({ fallback })`) =>
        `${renderBody}\nfunction Box({ fallback }: { fallback: string }) { return ${call}; }\nexport const Page = () => <Box fallback="w-[1px]" />;`;
      expect(await checkUi.ruleViolations(box(`function render(opts: { tone?: string; fallback: string }) { opts.tone ??= opts.fallback; return <View class={opts.tone} />; }`))).toContain(arbitrary);
      expect(await checkUi.ruleViolations(box(`function render(opts: { tone?: string; fallback: string }) { opts.tone = opts.fallback; return <View class={opts.tone} />; }`))).toContain(arbitrary);
      expect(await checkUi.ruleViolations(box(`function render(opts: { tone?: string; fallback: string }) { opts["tone"] = opts.fallback; return <View class={opts.tone} />; }`))).toContain(arbitrary);
      expect(await checkUi.ruleViolations(box(`function render(opts: { tone?: string; fallback: string }) { const a = opts; a.tone = opts.fallback; return <View class={opts.tone} />; }`))).toContain(arbitrary);
      expect(await checkUi.ruleViolations(box(`function render(opts: { tone?: string; fallback: string }) { Object.assign(opts, { tone: opts.fallback }); return <View class={opts.tone} />; }`))).toContain(arbitrary);
      expect(await checkUi.ruleViolations(box(`function render({ style, fallback }: { style: { tone?: string }; fallback: string }) { style.tone = fallback; return <View class={style.tone} />; }`, `render({ style: {}, fallback })`))).toContain(arbitrary);
      expect(await checkUi.ruleViolations(box(`function render({ style }: { style: { tone?: string; fallback: string } }) { style.tone = style.fallback; return <View class={style.tone} />; }`, `render({ style: { fallback } })`))).toContain(arbitrary);
      expect(await checkUi.ruleViolations(`function render(opts: { tone?: string }, _init: unknown) { return <View class={opts.tone} />; }\nfunction Box({ fallback }: { fallback: string }) { const o: { tone?: string } = {}; return render(o, (o.tone = fallback)); }\nexport const Page = () => <Box fallback="w-[1px]" />;`)).toContain(arbitrary);
      expect(await checkUi.ruleViolations(box(`function render(opts: { tone?: string }) { return <View class={opts.tone} />; }`, `render({ __proto__: { tone: fallback } } as { tone?: string })`))).toContain(arbitrary);
      expect(await checkUi.ruleViolations(box(`function render({ tone }: { tone?: string }) { return <View class={tone} />; }`, `render({ __proto__: { tone: fallback } } as { tone?: string })`))).toContain(arbitrary);
      expect(await checkUi.ruleViolations(`const render = ({ tone, label }: { tone: string; label: string }) => <View class={tone}><Text>{label}</Text></View>;\nconst a = render({ tone: "w-[1px]", label: "ok" });`)).toContain(arbitrary);
      expect(await checkUi.ruleViolations(`const Box = ({ tone = "w-[1px]" }: { tone?: string }) => <View class={tone} />;`)).toContain(arbitrary);
    });

    test("reads the binding each class name sees", async () => {
      const outer = `const cls = "w-[42px]";\nconst A = () => <View class={cls} />;\nfunction B() { const cls = "p-2"; return <View class={cls} />; }`;
      const siblings = `function A() { const cls = "w-[42px]"; return <View class={cls} />; }\nfunction B() { const cls = "p-2"; return <View class={cls} />; }`;
      expect(await checkUi.ruleViolations(outer)).toContain(arbitrary);
      expect(await checkUi.ruleViolations(siblings)).toContain(arbitrary);
    });
  });

  describe("narrow allow comment for non-class arbitrary-shaped literals", () => {
    const arbitrary = "writes an arbitrary [...] class";

    test("allows only the single matching literal on the next line when a reason is given", async () => {
      expect(
        await checkUi.ruleViolations(
          `// check-ui-allow-arbitrary: display label\nconst label = 'Array-shaped example: v2-[build-id]';`,
        ),
      ).toEqual([]);
      expect(
        await checkUi.ruleViolations(
          `const a = <Tag\n  // check-ui-allow-arbitrary: display label\n  text="v2-[build-id]"\n  tone="p-2"\n/>;`,
        ),
      ).toEqual([]);
      expect(
        await checkUi.ruleViolations(
          "// check-ui-allow-arbitrary: example token\nconst s = `v2-[${id}]`;",
        ),
      ).toEqual([]);
    });

    test("cannot cover a following unrelated literal, a second literal on the same line, a block, JSX text or a whole file", async () => {
      expect(
        await checkUi.ruleViolations(
          `// check-ui-allow-arbitrary: display label\nconst label = "v2-[build-id]";\nconst bad = <View class="w-[1px]" />;`,
        ),
      ).toContain(arbitrary);
      expect(
        await checkUi.ruleViolations(
          `// check-ui-allow-arbitrary: display label\n\nconst label = "v2-[build-id]";`,
        ),
      ).toContain(arbitrary);
      expect(
        await checkUi.ruleViolations(
          `// check-ui-allow-arbitrary: display label\nconst a = "v2-[build-id]", b = "w-[1px]";`,
        ),
      ).toContain(arbitrary);
      expect(
        await checkUi.ruleViolations(
          `// check-ui-allow-arbitrary: whole file\nimport { View } from "nsh";\nconst bad = <View class="w-[1px]" />;`,
        ),
      ).toContain(arbitrary);
      expect(
        await checkUi.ruleViolations(
          `/* check-ui-allow-arbitrary: block */\nconst label = "v2-[build-id]";`,
        ),
      ).toContain(arbitrary);
      expect(
        await checkUi.ruleViolations(
          `const a = <Text>\n// check-ui-allow-arbitrary: fake\n{"w-[1px]"}</Text>;`,
        ),
      ).toContain(arbitrary);
      expect(
        await checkUi.ruleViolations(
          `const s = "// check-ui-allow-arbitrary: fake";\nconst bad = "w-[1px]";`,
        ),
      ).toContain(arbitrary);
    });

    test("rejects an allow comment without a reason", async () => {
      expect(
        await checkUi.ruleViolations(`// check-ui-allow-arbitrary:\nconst label = "v2-[build-id]";`),
      ).toContain(arbitrary);
      expect(
        await checkUi.ruleViolations(`// check-ui-allow-arbitrary:   \nconst label = "v2-[build-id]";`),
      ).toContain(arbitrary);
      expect(
        await checkUi.ruleViolations(`// check-ui-allow-arbitrary\nconst label = "v2-[build-id]";`),
      ).toContain(arbitrary);
    });
  });

  test("rejects rgb() values with nested color functions", async () => {
    for (const color of [
      "rgb(calc(200 + 55) 0 0)",
      "rgba(255 0 0 / var(--opacity))",
      "rgb(from hsl(0 100% 50%) r g b)",
      "rgb(255 0 0 / var(--opacity))",
      "rgb(calc(128 + 127) 0 0)",
    ]) {
      expect(await checkUi.ruleViolations(`const c = "${color}";`)).toContain("writes a hex or rgb() color literal");
    }
  });

  test("rejects an nsh/base import with a template specifier", async () => {
    expect(await checkUi.ruleViolations("const m = import(`nsh/base`);")).toContain("imports a control from nsh/base");
  });

  test("lists screen paths with forward slashes and passes on the desktop tree", async () => {
    const files = checkUi.listScreenFiles();
    expect(files.length).toBeGreaterThan(0);
    expect(files.every((file) => !file.includes("\\"))).toBe(true);
    expect(await checkUi.layeringFailures()).toEqual([]);
  });
});
