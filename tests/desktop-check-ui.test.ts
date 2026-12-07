import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const checkUi = (await import(join(ROOT, "desktop/scripts/check-ui.mjs"))) as {
  LEGACY_SCREENS: readonly string[];
  listScreenFiles: () => string[];
  layeringFailures: () => string[];
  ruleViolations: (src: string) => string[];
};

describe("desktop check-ui layering gate", () => {
  test("allows TitleBar-only imports from nsh/base with either quote style", () => {
    expect(checkUi.ruleViolations(`import { TitleBar } from "nsh/base";`)).toEqual([]);
    expect(checkUi.ruleViolations(`import { TitleBar } from 'nsh/base';`)).toEqual([]);
  });

  test("rejects single-quoted, namespace, default, and aliased nsh/base control imports", () => {
    expect(checkUi.ruleViolations(`import { Button } from 'nsh/base';`)).toContain("imports a control from nsh/base");
    expect(checkUi.ruleViolations(`import * as Base from "nsh/base";`)).toContain("imports a control from nsh/base");
    expect(checkUi.ruleViolations(`import Base, { TitleBar } from 'nsh/base';`)).toContain("imports a control from nsh/base");
    expect(checkUi.ruleViolations(`import { Button as TitleBar } from "nsh/base";`)).toContain("imports a control from nsh/base");
  });

  test("rejects single-quoted, subpath, and namespace legacy-ui imports", () => {
    expect(checkUi.ruleViolations(`import { RhButton } from '../legacy-ui';`)).toContain("imports app/legacy-ui");
    expect(checkUi.ruleViolations(`import { RhButton } from "../legacy-ui/RhButton";`)).toContain("imports app/legacy-ui");
    expect(checkUi.ruleViolations(`import * as Legacy from '../../legacy-ui/index';`)).toContain("imports app/legacy-ui");
  });

  test("rejects arbitrary value classes and standalone arbitrary properties", () => {
    expect(checkUi.ruleViolations(`<View class="w-[42px]" />`)).toContain("writes an arbitrary [...] class");
    expect(checkUi.ruleViolations(`<View class="[width:42px]" />`)).toContain("writes an arbitrary [...] class");
    expect(checkUi.ruleViolations(`<View class="hover:[--gap:8px]" />`)).toContain("writes an arbitrary [...] class");
    expect(checkUi.ruleViolations(`type Pair = [width: number, height: number];`)).toEqual([]);
  });

  test("rejects raw hex and rgb()/rgba() color literals", () => {
    expect(checkUi.ruleViolations(`const c = "#112233";`)).toContain("writes a hex or rgb() color literal");
    expect(checkUi.ruleViolations(`const c = "rgb(10, 20, 30)";`)).toContain("writes a hex or rgb() color literal");
    expect(checkUi.ruleViolations(`const c = 'rgba(10, 20, 30, 0.5)';`)).toContain("writes a hex or rgb() color literal");
  });

  test("rejects nsh/base and legacy-ui imports written without whitespace", () => {
    expect(checkUi.ruleViolations(`import{Button}from "nsh/base";`)).toContain("imports a control from nsh/base");
    expect(checkUi.ruleViolations(`import{RhButton}from"../legacy-ui";`)).toContain("imports app/legacy-ui");
    expect(checkUi.ruleViolations(`import{TitleBar}from"nsh/base";`)).toEqual([]);
  });

  test("rejects an arbitrary value with quotes inside the class string", () => {
    expect(checkUi.ruleViolations(`<Text class="font-['Fira_Code'] text-sm" />`)).toContain("writes an arbitrary [...] class");
  });

  test("passes tuple types and colors named in comments", () => {
    expect(
      checkUi.ruleViolations(`type Size = [width:number];\n// tinted like rgb(10, 20, 30)\n/* rgba(0, 0, 0, 0.5) */`),
    ).toEqual([]);
  });

  test("lists screen paths with forward slashes and passes on the desktop tree", () => {
    const files = checkUi.listScreenFiles();
    expect(files.length).toBeGreaterThanOrEqual(checkUi.LEGACY_SCREENS.length);
    expect(files.every((file) => !file.includes("\\"))).toBe(true);
    expect(checkUi.layeringFailures()).toEqual([]);
  });
});
