import { closeSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { join, relative } from "node:path";

const MACHO_64 = 0xfeedfacf; // little-endian, every Mac processor since 10.15
const FAT = 0xcafebabe; // big-endian; a Java class file starts with it too
const LC_VERSION_MIN_MACOSX = 0x24;
const LC_BUILD_VERSION = 0x32;

const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const text = version => version.join(".").replace(/\.0$/, "");
const parse = version => {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(version);
  if (!match) throw new Error(`Not a macOS version: ${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
};

function sliceMinimum(view, start) {
  if (view.getUint32(start, true) !== MACHO_64) throw new Error("not a 64-bit Mach-O slice");
  let at = start + 32;
  for (let left = view.getUint32(start + 16, true); left > 0; left--) {
    const command = view.getUint32(at, true);
    const field = { [LC_BUILD_VERSION]: 12, [LC_VERSION_MIN_MACOSX]: 8 }[command];
    if (field) {
      const version = view.getUint32(at + field, true);
      return [version >>> 16, (version >>> 8) & 0xff, version & 0xff];
    }
    at += view.getUint32(at + 4, true);
  }
  throw new Error("no minimum macOS version");
}

/** The highest minimum macOS version of the slices in a Mach-O file; null for another file. */
export function machoMinimum(file) {
  const head = Buffer.alloc(8);
  const fd = openSync(file, "r");
  try { if (readSync(fd, head, 0, 8, 0) < 8) return null; } finally { closeSync(fd); }
  const thin = head.readUInt32LE(0) === MACHO_64;
  // The second word is the slice count here, and the class version (45 or more) in a Java file.
  const slices = head.readUInt32BE(0) === FAT && head.readUInt32BE(4) < 45 ? head.readUInt32BE(4) : 0;
  if (!thin && !slices) return null;
  const bytes = readFileSync(file);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const starts = thin ? [0] : Array.from({ length: slices }, (_, i) => view.getUint32(8 + i * 20 + 8));
  try {
    return starts.map(start => sliceMinimum(view, start)).sort(compare).at(-1);
  } catch (error) {
    throw new Error(`${file}: ${error.message}`);
  }
}

/** Refuse an app that holds a Mach-O file for a newer macOS than `declared` (LSMinimumSystemVersion). */
export function checkMacosMinimum(app, declared) {
  const limit = parse(declared);
  const found = readdirSync(app, { recursive: true, withFileTypes: true })
    .filter(item => item.isFile())
    .map(item => join(item.parentPath, item.name))
    .flatMap(file => {
      const minimum = machoMinimum(file);
      return minimum ? [{ file: relative(app, file), minimum }] : [];
    });
  if (found.length === 0) throw new Error(`No Mach-O file in ${app}`);
  for (const { file, minimum } of found) console.log(`macOS ${text(minimum)} or later: ${file}`);
  const newer = found.filter(item => compare(item.minimum, limit) > 0);
  if (newer.length) {
    throw new Error(`The app declares macOS ${declared}, but these files need a newer one: ${newer.map(item => `${item.file} (${text(item.minimum)})`).join(", ")}`);
  }
}
