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

  test("fails a screen off the list that renders a component of a listed screen", async () => {
    const sources = {
      "app/features/demo/Page.tsx": `import { Panel } from "./Panel";\nexport const Page = () => <Panel />;`,
      "app/features/demo/Panel.tsx": `import { RhCard } from "../../legacy-ui";\nexport const Panel = () => <RhCard />;`,
    };
    expect(await checkUi.layeringFailures(sources, ["app/features/demo/Panel.tsx"])).toEqual([
      "app/features/demo/Page.tsx: renders Panel from app/features/demo/Panel.tsx, still in LEGACY_SCREENS (compose app/ui instead)",
    ]);
    expect(await checkUi.layeringFailures(sources, ["app/features/demo/Page.tsx", "app/features/demo/Panel.tsx"])).toEqual([]);
  });

  test("lists screen paths with forward slashes and passes on the desktop tree", async () => {
    const files = checkUi.listScreenFiles();
    expect(files.length).toBeGreaterThanOrEqual(checkUi.LEGACY_SCREENS.length);
    expect(files.every((file) => !file.includes("\\"))).toBe(true);
    expect(await checkUi.layeringFailures()).toEqual([]);
  });
});
