import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const checkUi = (await import(join(ROOT, "desktop/scripts/check-ui.mjs"))) as {
  LEGACY_SCREENS: readonly string[];
  listScreenFiles: () => string[];
  layeringFailures: (sources?: Record<string, string>, legacy?: readonly string[]) => Promise<string[]>;
  ruleViolations: (src: string) => Promise<string[]>;
};

describe("desktop check-ui layering gate", () => {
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
    expect(await checkUi.ruleViolations(`const label = 'Array-shaped example: v2-[build-id]';`)).toEqual([]);
  });

  test("passes tuple types and colors named in comments", async () => {
    expect(
      await checkUi.ruleViolations(`type Size = [width:number];\n// tinted like rgb(10, 20, 30)\n/* rgba(0, 0, 0, 0.5) */`),
    ).toEqual([]);
  });

  describe("legacy taint over the import graph", () => {
    const PANEL = "app/features/demo/Panel.tsx";
    const panel = `import { RhCard } from "../../legacy-ui";\nexport const Panel = () => <RhCard />;\nexport const renderPanel = () => <Panel />;`;
    const failure = (file: string, chain: string) =>
      `${file}: imports legacy code: ${file} → ${chain} (compose app/ui instead)`;

    test("fails a screen off the list that value-imports a listed screen", async () => {
      const page = `import { Panel } from "./Panel";\nexport const Page = () => <Panel />;`;
      expect(await checkUi.layeringFailures({ "app/features/demo/Page.tsx": page, [PANEL]: panel }, [PANEL])).toEqual([
        failure("app/features/demo/Page.tsx", `${PANEL} (in LEGACY_SCREENS)`),
      ]);
    });

    test("fails a screen that renders a listed screen's helper call (renderPanel)", async () => {
      const page = `import { renderPanel } from "./Panel";\nexport const Page = () => <View>{renderPanel()}</View>;`;
      expect(await checkUi.layeringFailures({ "app/features/demo/Page.tsx": page, [PANEL]: panel }, [PANEL])).toEqual([
        failure("app/features/demo/Page.tsx", `${PANEL} (in LEGACY_SCREENS)`),
      ]);
    });

    test("passes a type-only import of a listed screen", async () => {
      const page = `import type { PanelProps } from "./Panel";\nimport { type Tone } from "./Panel";\nexport const Page = () => <View />;`;
      expect(await checkUi.layeringFailures({ "app/features/demo/Page.tsx": page, [PANEL]: panel }, [PANEL])).toEqual([]);
    });

    test("taints a re-export, an export * and a template import() of a listed screen", async () => {
      const sources = {
        "app/features/demo/Named.tsx": `export { Panel as Box } from "./Panel";`,
        "app/features/demo/Star.tsx": `export * from "./Panel";`,
        "app/features/demo/Lazy.tsx": "export const load = () => import(`./Panel`);",
        "app/features/demo/Page.tsx": `import { Box } from "./Named";\nexport const Page = () => <Box />;`,
        [PANEL]: panel,
      };
      expect(await checkUi.layeringFailures(sources, [PANEL])).toEqual([
        failure("app/features/demo/Lazy.tsx", `${PANEL} (in LEGACY_SCREENS)`),
        failure("app/features/demo/Named.tsx", `${PANEL} (in LEGACY_SCREENS)`),
        failure("app/features/demo/Page.tsx", `app/features/demo/Named.tsx → ${PANEL} (in LEGACY_SCREENS)`),
        failure("app/features/demo/Star.tsx", `${PANEL} (in LEGACY_SCREENS)`),
      ]);
    });

    test("passes taint through non-screen modules and stops it at the kit", async () => {
      const sources = {
        "app/api/legacy-helper.ts": `export { RhCard } from "../legacy-ui";`,
        "app/ui/button.tsx": `import { Button as BaseButton } from "nsh/base";\nexport const Button = BaseButton;`,
        "app/features/demo/Kit.tsx": `import { Button } from "../../ui/button";\nexport const Kit = () => <Button />;`,
        "app/features/demo/Page.tsx": `import { RhCard } from "../../api/legacy-helper";\nexport const Page = () => <RhCard />;`,
      };
      expect(await checkUi.layeringFailures(sources, [])).toEqual([
        failure("app/features/demo/Page.tsx", "app/api/legacy-helper.ts → app/legacy-ui"),
      ]);
    });

    test("keeps a listed screen that passes its own rules but imports a listed screen on the list", async () => {
      const page = `import { Panel } from "./Panel";\nexport const Page = () => <Panel />;`;
      expect(
        await checkUi.layeringFailures({ "app/features/demo/Page.tsx": page, [PANEL]: panel }, ["app/features/demo/Page.tsx", PANEL]),
      ).toEqual([]);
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
      expect(await checkUi.ruleViolations(src)).toContain(arbitrary);
    });

    test("reads a reassigned variable", async () => {
      expect(await checkUi.ruleViolations(`let c = "p-2";\nc = "w-[1px]";\nconst a = <View class={c} />;`)).toContain(arbitrary);
    });

    test("reads a constant of another scanned file", async () => {
      const sources = {
        "app/features/demo/styles.ts": `export const BOX = "w-[42px]";`,
        "app/features/demo/Page.tsx": `import { BOX } from "./styles";\nexport const Page = () => <View class={BOX} />;`,
      };
      expect(await checkUi.layeringFailures(sources, [])).toEqual([
        `app/features/demo/Page.tsx: ${arbitrary} (compose app/ui instead)`,
      ]);
    });

    test("reads every same-name binding, so a later or sibling declaration hides none", async () => {
      const outer = `const cls = "w-[42px]";\nconst A = () => <View class={cls} />;\nfunction B() { const cls = "p-2"; return <View class={cls} />; }`;
      const siblings = `function A() { const cls = "w-[42px]"; return <View class={cls} />; }\nfunction B() { const cls = "p-2"; return <View class={cls} />; }`;
      expect(await checkUi.ruleViolations(outer)).toContain(arbitrary);
      expect(await checkUi.ruleViolations(siblings)).toContain(arbitrary);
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
    expect(files.length).toBeGreaterThanOrEqual(checkUi.LEGACY_SCREENS.length);
    expect(files.every((file) => !file.includes("\\"))).toBe(true);
    expect(await checkUi.layeringFailures()).toEqual([]);
  });
});
