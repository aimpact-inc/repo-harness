// Starts the development app against this checkout's Operator, opens every sidebar page and takes screenshots.
// `nsh test`, `nsh build` and `nsh package` can resolve another package export than the development bundle, so only
// the development host shows a module that breaks there. The run stays off the screen and uses a throwaway home.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import * as consoleText from "../app/i18n/console.ts";

const BUILD_LIMIT_MS = 30 * 60_000;
const STOP_LIMIT_MS = 15_000;

const { values: { out, steps } } = parseArgs({ options: {
  out: { type: "string", short: "o" }, steps: { type: "string" },
} });
if (process.platform !== "darwin") throw new Error("verify:app needs the macOS development host.");
if (steps && !existsSync(steps)) throw new Error(`No steps file at ${steps}`);
const extraSteps = steps ? readFileSync(steps, "utf8") : "";

const started = Date.now();
const desktop = resolve(import.meta.dir, "..");
const temporary = realpathSync(tmpdir());
const scratch = mkdtempSync(join(temporary, "rh-verify-app-"));
const output = out ? resolve(out) : mkdtempSync(join(temporary, "rh-desktop-shots-"));
mkdirSync(output, { recursive: true });
const home = join(scratch, "home");
const repository = join(scratch, "sample-repository");
mkdirSync(home);
mkdirSync(repository);

// An allowlist, so no token of the caller reaches the app. The Rust toolchain and its cache stay the caller's.
const env = {
  HOME: home, CFFIXED_USER_HOME: home, SHELL: "/bin/sh", LANG: "en_US.UTF-8", PATH: process.env.PATH, TMPDIR: temporary,
  CARGO_HOME: process.env.CARGO_HOME ?? join(homedir(), ".cargo"),
  RUSTUP_HOME: process.env.RUSTUP_HOME ?? join(homedir(), ".rustup"),
};

const PAGES = ["home", "whiteboard", "pm", "board", "architecture", "docs", "environment", "tools"];
const LIGHT = "light-1440x900-en";
const DARK = "dark-920x620-zh";

// Runs in `nsh test --attach`, where `app` is the running app. NSH stops one attached run after 30 seconds.
const SHARED = `
const look = (name) => app.screenshot(${JSON.stringify(output)} + "/" + name + ".png");
const reading = ${JSON.stringify([consoleText.en, consoleText.zh].map(text => text["console.env.reading"]))};
const busy = (node) => node !== null && (node.busy === true || node.children.some(busy));
const settled = () => {
  const texts = app.texts("id:workspace-host");
  return texts.join("").trim() !== "" && !texts.some(text => reading.includes(text)) && !busy(app.accessibility("id:workspace-host"));
};
const pages = async (label) => {
  for (const page of ${JSON.stringify(PAGES)}) {
    // The project row opens the PM. Every other page has its own row.
    await app.press(page === "pm" ? "id:rail-chats >> role:button" : "id:nav-item-" + page);
    await app.waitUntil(settled, { timeout: 15_000 }).catch(() => {
      throw new Error("The page " + page + " stays empty or keeps loading: " + app.texts("id:workspace-host").join(" | "));
    });
    await look(page + "-" + label);
  }
};
`;
const RUNS = [`
await app.waitUntil(() => app.shows("id:nav-rail") || app.shows("id:startup-error-view"), { timeout: 25_000 });
if (app.shows("id:startup-error-view")) throw new Error("The app did not start: " + app.texts().join(" | "));
`, `
await app.setColorScheme("light");
await app.setViewport(1440, 900);
await pages("${LIGHT}");
`, `
await app.setColorScheme("dark");
await app.setViewport(920, 620);
await app.press("id:locale-toggle");
await pages("${DARK}");
`, ...(extraSteps ? [extraSteps] : [])];

function prepare(cwd, ...cmd) {
  const result = Bun.spawnSync(cmd, { cwd, env });
  if (!result.success) throw new Error(`${cmd.join(" ")} failed (${result.exitCode})\n${result.stderr}`);
}

let log = "";
let host;
async function follow(stream) {
  const decoder = new TextDecoder();
  for await (const chunk of stream) log += decoder.decode(chunk, { stream: true });
}
const errors = () => log.split("\n").filter(line => /^error\b/.test(line));

async function stop() {
  if (host && host.exitCode === null) {
    host.kill("SIGINT");
    await Promise.race([host.exited, Bun.sleep(STOP_LIMIT_MS)]);
    if (host.exitCode === null) host.kill("SIGKILL");
  }
  writeFileSync(join(output, "app.log"), log);
  // The environment check starts agent CLIs. They can end after the Operator and write their home again.
  const deadline = Date.now() + STOP_LIMIT_MS;
  for (let quiet = 0; quiet < 4 && Date.now() < deadline; quiet += 1) {
    if (existsSync(scratch)) quiet = 0;
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
    await Bun.sleep(500);
  }
  if (existsSync(scratch)) console.error(`Not removed, a process still writes there: ${scratch}`);
}
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => void stop().finally(() => process.exit(130)));

try {
  prepare(repository, "git", "init", "-q");
  prepare(repository, process.execPath, "--no-env-file", join(desktop, "../src/cli/index.ts"), "init", "--json");
  prepare(repository, "git", "add", "-A");
  prepare(repository, "git", "-c", "user.name=sample", "-c", "user.email=sample@example.invalid", "commit", "-qm", "sample");

  console.log("Building and starting the development app. The first run compiles the Rust host.");
  host = Bun.spawn(["nsh", "run", "--target", "macos", "--headless", "--port", "0"], {
    cwd: desktop, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  void follow(host.stdout);
  void follow(host.stderr);
  const deadline = Date.now() + BUILD_LIMIT_MS;
  while (!/ connected, build \d+/.test(log)) {
    if (host.exitCode !== null || errors().length > 0) throw new Error("The development app did not start.");
    if (Date.now() > deadline) throw new Error("The development app did not start within 30 minutes.");
    await Bun.sleep(200);
  }

  // The throwaway home holds one development session, so a bare --attach cannot reach another app.
  for (const steps of RUNS) {
    const drive = Bun.spawn(["nsh", "test", "--attach"], {
      cwd: desktop, env, stdin: new Blob([SHARED, steps]), stdout: "inherit", stderr: "inherit",
    });
    if (await drive.exited !== 0) throw new Error("A step failed in the running app.");
  }
  // `nsh test` also passes when it runs no step, so only new screenshots prove the visit.
  const missing = [LIGHT, DARK].flatMap(label => PAGES.map(page => `${page}-${label}.png`))
    .filter(name => !((statSync(join(output, name), { throwIfNoEntry: false })?.mtimeMs ?? 0) >= started));
  if (missing.length > 0) throw new Error(`No new screenshot: ${missing.join(", ")}`);
  if (errors().length > 0) throw new Error("The running app logged an error.");
  console.log(`Verified. Look at the screenshots in ${output}`);
} catch (error) {
  const cause = errors().length > 0 ? errors() : log.split("\n").filter(line => !line.startsWith("warn ")).slice(-15);
  console.error(`${error.message}\n${cause.join("\n")}\nLog: ${join(output, "app.log")}`);
  process.exitCode = 1;
} finally {
  await stop();
}
