import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

// Reuse NSH's installer identity, file list, shortcuts and uninstaller.
// Never publish the installer NSH built before the bundled RH runtime was added.
export function compileWindowsSetup({ stage, scratch, name, compiler, run }) {
  const script = join(stage, name + ".iss");
  const output = join(scratch, name + "-setup.exe");
  if (!existsSync(script)) throw new Error("NSH did not generate its Windows installer script.");
  if (existsSync(output)) throw new Error("Windows installer preview output already exists.");
  run(stage, compiler, "/Q", `/O${scratch}`, script);
  if (!existsSync(output) || !statSync(output).isFile() || statSync(output).size === 0) {
    throw new Error("NSH Setup did not produce a non-empty installer.");
  }
  return output;
}
