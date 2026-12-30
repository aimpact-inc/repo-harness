// Collects the license files of everything that the Desktop archive carries, and checks them in the extracted archive.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const desktop = resolve(import.meta.dir, "..");
const NAME = /^(licen[sc]e|copying|copyright|notice|unlicense|third[-_]party)/i;
// The app draws these icons, so their files must be there and not only an SPDX name.
const REQUIRED = { "kubai-icons-nsh": ["LICENSE", "THIRD-PARTY-NOTICES.txt"] };

function licenseFiles(dir) {
  // nsh-design keeps the licenses of its fonts and icons beside the generated files.
  return [dir, join(dir, "src/generated")].filter(existsSync).flatMap(from => readdirSync(from, { withFileTypes: true })
    .filter(entry => entry.isFile() && NAME.test(entry.name)).map(entry => join(from, entry.name)));
}

/** The crates that Cargo links for this host. Build and dev dependencies are not in the app. */
export function cargoPackages(manifest) {
  const run = (...cmd) => {
    const result = Bun.spawnSync(cmd, { stderr: "inherit" });
    if (!result.success) throw new Error(`${cmd.join(" ")} failed (${result.exitCode})`);
    return result.stdout.toString();
  };
  const host = /^host: (.+)$/m.exec(run("rustc", "-vV"))?.[1];
  if (!host) throw new Error("rustc names no host");
  const metadata = JSON.parse(run("cargo", "metadata", "--format-version", "1", "--filter-platform", host, "--manifest-path", manifest));
  const nodes = new Map(metadata.resolve.nodes.map(node => [node.id, node]));
  const linked = new Set(metadata.workspace_members);
  for (const id of linked) {
    for (const dep of nodes.get(id).deps) if (dep.dep_kinds.some(kind => kind.kind === null)) linked.add(dep.pkg);
  }
  return metadata.packages.filter(pkg => linked.has(pkg.id)).map(pkg => {
    const dir = dirname(pkg.manifest_path);
    const named = pkg.license_file ? [resolve(dir, pkg.license_file)] : [];
    return { kind: "cargo", name: pkg.name, version: pkg.version, license: pkg.license, source: pkg.repository, local: pkg.source === null, files: [...new Set([...named, ...licenseFiles(dir)])] };
  // The native module of this repository and the generated runner are local crates without a license of their own.
  }).filter(({ local, license, files }) => !local || license || files.length);
}

/** The production npm packages that the NSH bundle can include. */
export function npmPackages(root) {
  const found = new Map();
  const visit = (name, from) => {
    let dir = from;
    while (!existsSync(join(dir, "node_modules", name, "package.json"))) {
      if (dirname(dir) === dir) throw new Error(`${name} is not installed for ${from}`);
      dir = dirname(dir);
    }
    dir = join(dir, "node_modules", name);
    if (found.has(dir)) return;
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    found.set(dir, { kind: "npm", name, version: pkg.version, license: pkg.license, source: pkg.repository?.url ?? pkg.repository, files: licenseFiles(dir) });
    for (const dep of Object.keys(pkg.dependencies ?? {})) visit(dep, dir);
  };
  for (const name of Object.keys(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).dependencies)) visit(name, root);
  return [...found.values()];
}

/** The workspace that `nsh package` generated and built for the native modules. */
function nshWorkspace() {
  const manifests = readdirSync(join(desktop, ".nsh"), { withFileTypes: true }).filter(entry => entry.isDirectory())
    .map(entry => join(desktop, ".nsh", entry.name, "Cargo.toml")).filter(existsSync);
  if (manifests.length !== 1) throw new Error(`Expected one Cargo workspace below desktop/.nsh, found ${manifests.length}`);
  return manifests[0];
}

export function writeLicenses(out, packages = [...cargoPackages(nshWorkspace()), ...npmPackages(desktop)]) {
  mkdirSync(out);
  const index = packages.map(({ files, local, ...pkg }) => {
    const dir = `${pkg.kind}/${pkg.name.replace("/", "+")}-${pkg.version}`;
    if (files.length) mkdirSync(join(out, dir), { recursive: true });
    return { ...pkg, files: files.map(file => {
      copyFileSync(file, join(out, dir, basename(file)));
      return `${dir}/${basename(file)}`;
    }) };
  });
  // Bun and the fonts have no package that carries their license.
  for (const file of readdirSync(join(desktop, "licenses"))) {
    copyFileSync(join(desktop, "licenses", file), join(out, file));
    index.push({ kind: "file", name: file.replace(/-(LICENSE|OFL)\..+$/, ""), files: [file] });
  }
  writeFileSync(join(out, "index.json"), JSON.stringify(index, null, 1) + "\n");
}

export function checkLicenses(out) {
  const index = JSON.parse(readFileSync(join(out, "index.json"), "utf8"));
  const missing = index.flatMap(pkg => pkg.files.filter(file => !existsSync(join(out, file)) || statSync(join(out, file)).size === 0));
  for (const pkg of index) if (!pkg.files.length && !pkg.license) missing.push(`a license for ${pkg.name} ${pkg.version}`);
  for (const [name, files] of Object.entries(REQUIRED)) {
    const present = index.filter(pkg => pkg.name === name).flatMap(pkg => pkg.files.map(file => basename(file)));
    for (const file of files) if (!present.includes(file)) missing.push(`${name}/${file}`);
  }
  for (const file of readdirSync(join(desktop, "licenses"))) if (!existsSync(join(out, file))) missing.push(file);
  if (missing.length) throw new Error(`The archive has no license file: ${[...new Set(missing)].join(", ")}`);
  console.log(`Verified the licenses of ${index.length} bundled packages`);
}
