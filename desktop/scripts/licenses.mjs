// Collects the license files of everything that the Desktop archive carries, and checks them in the extracted archive.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const desktop = resolve(import.meta.dir, "..");
const NAME = /^(licen[sc]e|copying|copyright|notice|unlicense|third[-_]party)/i;
const TEXT = /^(licen[sc]e|copying|unlicen[sc]e)/i;
// The app draws these icons, so their files must be there and not only an SPDX name.
const REQUIRED = { "kubai-icons-nsh": ["LICENSE", "THIRD-PARTY-NOTICES.txt"] };
const FONT = /SIL OPEN FONT LICENSE Version 1\.1[\s\S]+Permission is hereby granted, free of charge/;
/**
 * What the app carries without a package: Bun and the fonts. Each file must hold its license, and the check reads this
 * list and not the source directory. Bun ships its notices without a license text, and names MIT for itself, LGPL-2 for
 * JavaScriptCore and LGPL-2.1 for TinyCC, which it links statically.
 */
const MATERIALS = [
  {
    name: "Bun", version: Bun.version, license: "MIT", source: "https://github.com/oven-sh/bun",
    files: { "Bun-LICENSE.md": /Bun itself is MIT-licensed[\s\S]+JavaScriptCore/ },
    standard: { "MIT": /Permission is hereby granted, free of charge/, "LGPL-2.0-only": /GNU LIBRARY GENERAL PUBLIC LICENSE\s+Version 2,/, "LGPL-2.1-only": /GNU LESSER GENERAL PUBLIC LICENSE\s+Version 2\.1,/ },
  },
  { name: "IBMPlexSans", license: "OFL-1.1", files: { "IBMPlexSans-OFL.txt": FONT } },
  { name: "JetBrainsMono", license: "OFL-1.1", files: { "JetBrainsMono-OFL.txt": FONT } },
  { name: "SpaceGrotesk", license: "OFL-1.1", files: { "SpaceGrotesk-OFL.txt": FONT } },
];
const spdx = id => join(desktop, "licenses/spdx", `${id}.txt`);
const materialFiles = ({ name, files, standard = {} }) => ({ ...files, ...Object.fromEntries(Object.entries(standard).map(([id, text]) => [`${name}-LICENSE-${id}.txt`, text])) });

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
    return { kind: "cargo", name: pkg.name, version: pkg.version, license: pkg.license, source: pkg.repository, authors: pkg.authors, local: pkg.source === null, files: [...new Set([...named, ...licenseFiles(dir)])] };
  // The native module of this repository and the generated runner are local crates without a license of their own.
  }).filter(({ local, license, files }) => !local || license || files.length);
}

/** The production npm packages that the package.json of `root` needs, as Node resolves them. */
export function npmPackages(root) {
  const found = new Map();
  const visit = (name, from, optional = false) => {
    let dir = from;
    while (!existsSync(join(dir, "node_modules", name, "package.json"))) {
      if (dirname(dir) === dir && optional) return;
      if (dirname(dir) === dir) throw new Error(`${name} is not installed for ${from}`);
      dir = dirname(dir);
    }
    dir = join(dir, "node_modules", name);
    if (found.has(dir)) return;
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    found.set(dir, { kind: "npm", name: pkg.name, version: pkg.version, license: pkg.license, source: pkg.repository?.url ?? pkg.repository, authors: [pkg.author?.name ?? pkg.author].filter(Boolean), files: licenseFiles(dir) });
    needs(pkg, dir);
  };
  // Bun installs an optional dependency, such as a native module, only for the host that it fits.
  const needs = (pkg, dir) => {
    const names = [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.optionalDependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {})];
    for (const name of new Set(names)) visit(name, dir, pkg.dependencies?.[name] === undefined || pkg.optionalDependencies?.[name] !== undefined);
  };
  needs(JSON.parse(readFileSync(join(root, "package.json"), "utf8")), root);
  return [...found.values()];
}

// NSH generates this Cargo workspace for the native modules and builds the release runner from it.
const workspace = join(desktop, ".nsh/rust/Cargo.toml");

/**
 * The standard text for a package that names its license and ships no text. A choice (`OR`, `/`) needs one of its licenses,
 * and `AND` needs each of them. Null when `licenses/spdx` lacks a text.
 */
function standardText({ name, version, license, source, authors }, shipped) {
  const expression = String(license ?? "").replace(/ WITH [\w.-]+/g, "");
  const ids = part => part.match(/[\w.+-]+/g)?.filter(word => word !== "AND" && word !== "OR") ?? [];
  // With both operators and parentheses, every license counts.
  const choices = /\bAND\b/.test(expression) && expression.includes("(") ? [ids(expression)] : expression.split(/ OR |\//).map(ids);
  const chosen = choices.find(choice => choice.length && choice.every(id => existsSync(spdx(id))));
  if (!chosen) return null;
  return { file: `LICENSE-${chosen.join("+")}.txt`, text: [
    `${name} ${version} names the license "${license}" and ships ${shipped ? "fewer texts than it names" : "no license text"}.`,
    ...(authors?.length ? [`Authors: ${authors.join(", ")}`] : []), ...(source ? [`Source: ${source}`] : []),
    ...chosen.flatMap(id => [`The standard text of ${id} follows.`, "", readFileSync(spdx(id), "utf8")]),
  ].join("\n") };
}

/** `runtime` is the directory of the packaged CLI. Its packages are not those of the app. */
export function writeLicenses(out, runtime, packages = [...cargoPackages(workspace), ...npmPackages(desktop), ...npmPackages(runtime)]) {
  mkdirSync(out);
  const unique = new Map(packages.map(pkg => [`${pkg.kind}/${pkg.name.replace("/", "+")}-${pkg.version}`, pkg]));
  const index = [...unique].map(([dir, { files, local, ...pkg }]) => {
    mkdirSync(join(out, dir), { recursive: true });
    const copied = files.map(file => {
      copyFileSync(file, join(out, dir, basename(file)));
      return `${dir}/${basename(file)}`;
    });
    const shipped = files.filter(file => TEXT.test(basename(file))).length;
    // One file can hold several texts, but it does not have to, so a package with AND gets each text that it names.
    const standard = shipped === 0 || shipped < String(pkg.license ?? "").split(/\bAND\b/).length ? standardText(pkg, shipped > 0) : null;
    if (standard) {
      writeFileSync(join(out, dir, standard.file), standard.text);
      copied.push(`${dir}/${standard.file}`);
    }
    return { ...pkg, files: copied };
  });
  for (const { files, standard = {}, ...material } of MATERIALS) {
    for (const file of Object.keys(files)) copyFileSync(join(desktop, "licenses", file), join(out, file));
    for (const id of Object.keys(standard)) {
      writeFileSync(join(out, `${material.name}-LICENSE-${id}.txt`), [
        `${material.name} ${material.version} ships no text of ${id}, and its license file has no copyright line. ${Object.keys(files)[0]} is that file; it says what the license covers.`,
        `Source: ${material.source}`, `The standard text of ${id} follows.`, "", readFileSync(spdx(id), "utf8"),
      ].join("\n"));
    }
    index.push({ kind: "file", ...material, files: Object.keys(materialFiles({ ...material, files, standard })) });
  }
  writeFileSync(join(out, "index.json"), JSON.stringify(index, null, 1) + "\n");
}

/** Every package directory below `root`, found from the files and not from the dependency graph that wrote the index. */
function installedPackages(root) {
  const modules = join(root, "node_modules");
  if (!existsSync(modules)) return [];
  const names = readdirSync(modules).flatMap(name => name.startsWith("@") ? readdirSync(join(modules, name)).map(child => `${name}/${child}`) : name);
  return names.map(name => join(modules, name)).filter(dir => existsSync(join(dir, "package.json")))
    .flatMap(dir => [JSON.parse(readFileSync(join(dir, "package.json"), "utf8")), ...installedPackages(dir)]);
}

export function checkLicenses(out, runtime) {
  const index = JSON.parse(readFileSync(join(out, "index.json"), "utf8"));
  const missing = index.flatMap(pkg => pkg.files.filter(file => !existsSync(join(out, file)) || statSync(join(out, file)).size === 0));
  for (const pkg of index) {
    if (pkg.kind !== "file" && !pkg.files.some(file => TEXT.test(basename(file)))) missing.push(`a license text for ${pkg.name} ${pkg.version} (${pkg.license})`);
  }
  const listed = new Set(index.map(pkg => `${pkg.name} ${pkg.version}`));
  for (const pkg of installedPackages(runtime)) if (!listed.has(`${pkg.name} ${pkg.version}`)) missing.push(`an entry for ${pkg.name} ${pkg.version}`);
  for (const [name, files] of Object.entries(REQUIRED)) {
    const present = index.filter(pkg => pkg.name === name).flatMap(pkg => pkg.files.map(file => basename(file)));
    for (const file of files) if (!present.includes(file)) missing.push(`${name}/${file}`);
  }
  for (const material of MATERIALS) {
    if (!index.some(pkg => pkg.kind === "file" && pkg.name === material.name)) missing.push(`an entry for ${material.name}`);
    for (const [file, text] of Object.entries(materialFiles(material))) {
      if (!existsSync(join(out, file)) || !text.test(readFileSync(join(out, file), "utf8"))) missing.push(file);
    }
  }
  if (missing.length) throw new Error(`The archive has no license file: ${[...new Set(missing)].join(", ")}`);
  console.log(`Verified the licenses of ${index.length} bundled packages`);
}
